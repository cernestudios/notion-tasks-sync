import contextlib
import io
import unittest
from unittest.mock import Mock, patch
import requests
import sync


def response(status=200, data=None, headers=None):
    result = Mock(status_code=status, headers=headers or {})
    result.json.return_value = data
    return result


def item(page_id='p1'):
    return {'id': page_id, 'url': 'https://notion.so/' + page_id,
            'last_edited_time': '2026-12-01T00:00:00Z',
            'properties': {
                sync.NOTION_TITLE_PROPERTY: {'type': 'title', 'title': [{'plain_text': 'Real task'}]},
                sync.NOTION_DATE_PROPERTY: {'type': 'date', 'date': {'start': '2026-12-03'}}}}


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.output = contextlib.redirect_stdout(io.StringIO())
        self.output.__enter__()
        self.addCleanup(self.output.__exit__, None, None, None)

    @patch('sync.time.sleep')
    @patch('sync.requests.request')
    def test_connection_drop_recovers_with_timeout(self, request, sleep):
        request.side_effect = [requests.ConnectionError('dropped'), response()]
        sync.notion_request('POST', 'https://api.notion.com/query', retry_safe=True)
        self.assertEqual(request.call_count, 2)
        self.assertEqual(request.call_args.kwargs['timeout'], (10, 30))
        sleep.assert_called_once_with(1)

    @patch('sync.time.sleep')
    @patch('sync.requests.request', side_effect=requests.Timeout)
    def test_timeout_exhaustion_is_bounded(self, request, sleep):
        with self.assertRaises(sync.SyncError):
            sync.notion_request('POST', 'query', retry_safe=True)
        self.assertEqual(request.call_count, 4)
        self.assertEqual([c.args[0] for c in sleep.call_args_list], [1, 2, 4])

    @patch('sync.time.sleep')
    @patch('sync.requests.request')
    def test_rate_limit_obeys_retry_after(self, request, sleep):
        request.side_effect = [response(429, headers={'Retry-After': '7'}), response()]
        sync.notion_request('POST', 'query', retry_safe=True)
        sleep.assert_called_once_with(7)

    @patch('sync.time.sleep')
    @patch('sync.requests.request')
    def test_long_cooldown_is_not_retried_early(self, request, sleep):
        request.return_value = response(429, headers={'Retry-After': '120'})
        with self.assertRaises(sync.SyncError):
            sync.notion_request('POST', 'query', retry_safe=True)
        self.assertEqual(request.call_count, 1)
        sleep.assert_not_called()

    @patch('sync.requests.request')
    def test_auth_error_fails_immediately(self, request):
        request.return_value = response(401)
        with self.assertRaises(sync.SyncError):
            sync.notion_request('POST', 'query', retry_safe=True)
        self.assertEqual(request.call_count, 1)

    @patch('sync.requests.request', side_effect=requests.ConnectionError)
    def test_create_is_not_replayed_after_ambiguous_failure(self, request):
        with self.assertRaises(sync.SyncError):
            sync.create_notion_page('New task', '2026-12-03')
        self.assertEqual(request.call_count, 1)

    @patch('sync.time.sleep')
    @patch('sync.requests.request')
    def test_partial_notion_read_never_starts_reconciliation(self, request, sleep):
        request.side_effect = [response(data={'results': [item()], 'has_more': True, 'next_cursor': 'p2'})] + [response(503)] * 4
        with patch('sync.validate_env'), patch('sync.get_google_calendar_service'), patch('sync.sync_calendar_to_notion') as c2n, patch('sync.sync_notion_to_calendar') as n2c:
            with self.assertRaises(sync.SyncError):
                sync.main()
            c2n.assert_not_called()
            n2c.assert_not_called()

    @patch('sync.notion_request')
    def test_missing_notion_cursor_is_failure(self, request):
        request.return_value = response(data={'results': [item()], 'has_more': True})
        with self.assertRaises(sync.SyncError):
            sync.get_notion_items()

    @patch('sync.notion_request')
    def test_complete_notion_pagination(self, request):
        request.side_effect = [response(data={'results': [item()], 'has_more': True, 'next_cursor': 'c'}), response(data={'results': [item('p2')], 'has_more': False})]
        self.assertEqual(len(sync.get_notion_items()), 2)
        self.assertEqual(request.call_args.kwargs['json']['start_cursor'], 'c')

    def test_calendar_pagination_and_read_retries(self):
        service = Mock()
        service.events().list().execute.side_effect = [{'items': [{'id': 'e1'}], 'nextPageToken': 'next'}, {'items': [{'id': 'e2'}]}]
        self.assertEqual(len(sync.list_calendar_events(service)), 2)
        self.assertEqual(service.events().list.call_args.kwargs['pageToken'], 'next')
        service.events().list().execute.assert_called_with(num_retries=3)

    def test_partial_calendar_read_never_writes(self):
        for reconcile in [lambda s: sync.sync_calendar_to_notion(s, [item()]), lambda s: sync.sync_notion_to_calendar(s, [item()], {'p1'})]:
            service = Mock()
            service.events().list().execute.side_effect = [{'items': [], 'nextPageToken': 'next'}, RuntimeError('page two failed')]
            with self.assertRaises(RuntimeError):
                reconcile(service)
            service.events().delete.assert_not_called()
            service.events().insert.assert_not_called()
            service.events().update.assert_not_called()

    @patch('sync.notion_request')
    def test_blank_title_guard_survives(self, request):
        request.return_value = response()
        sync.update_notion_page('p1', 'Untitled Event', '2026-12-03')
        props = request.call_args.kwargs['json']['properties']
        self.assertNotIn(sync.NOTION_TITLE_PROPERTY, props)

    def test_no_change_run_uses_one_calendar_list(self):
        page = item()
        event = sync.notion_to_calendar_event(page)
        event.update(id='event', extendedProperties={'private': {'notion_id': 'p1'}})
        service = Mock()
        service.events().list().execute.return_value = {'items': [event]}
        service.events().list.reset_mock()
        self.assertEqual(sync.sync_notion_to_calendar(service, [page], {'p1'}), (0, 0, 0, 0))
        self.assertEqual(service.events().list.call_count, 1)
        service.events().update.assert_not_called()
        service.events().delete.assert_not_called()

    def test_write_failure_fails_run_and_skips_deletions(self):
        service = Mock()
        service.events().list().execute.return_value = {'items': [{'id': 'orphan', 'extendedProperties': {'private': {'notion_id': 'gone'}}}]}
        service.events().insert().execute.side_effect = RuntimeError('write failed')
        with self.assertRaises(sync.SyncError):
            sync.sync_notion_to_calendar(service, [item()], {'p1'})
        service.events().delete.assert_not_called()

    def test_timezone_format_does_not_cause_fake_change(self):
        self.assertTrue(sync.date_values_equal('2026-12-03T09:00:00+11:00', '2026-12-02T22:00:00.000Z'))

    @patch('sync.build')
    @patch('sync.service_account.Credentials.from_service_account_info')
    def test_google_transport_has_timeout(self, credentials, build):
        with patch.object(sync, 'GOOGLE_CREDENTIALS_JSON', '{}'):
            sync.get_google_calendar_service()
        self.assertEqual(build.call_args.kwargs['http'].http.timeout, 30)


if __name__ == '__main__':
    unittest.main()

