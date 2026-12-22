"""Platform dispatch chooses the executor independently of Jira assignees."""
import copy
import io
import tempfile
import zipfile
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pilot import matches_registered_input, Bridge, BridgeError, jira_fingerprint
from jira_intake import manual_rule
from jira_dispatch import authorized


class JiraAssigneePolicyTest(unittest.TestCase):
    def setUp(self):
        self.rule = {'enabled': True, 'jiraPatConfigured': True, 'jiraAssignee': 'zhangzl', 'jiraProjectKey': 'ATSES', 'projectId': 'project', 'workspaceId': 'workspace', 'readyStatuses': ['修复中'], 'issueTypes': ['线上问题']}
        self.issue = {'fields': {'summary': 'fixture', 'description': 'requirement', 'attachment': [], 'issuetype': {'name': '线上问题'}, 'status': {'name': '修复中', 'statusCategory': {'key': 'indeterminate'}}, 'assignee': {'name': 'chenjj1708'}}}
        self.request = {'jira_key': 'ATSES-513404', 'project_id': 'project', 'workspace_id': 'workspace'}

    def test_local_intake_accepts_other_assignees_but_keeps_scope_and_status_gates(self):
        b = Mock()
        with patch('jira_dispatch.rule_for', return_value=self.rule):
            self.assertEqual(manual_rule(b, self.request, self.issue), self.rule)
            for field, value in [('project_id', 'other'), ('jira_key', 'OTHER-1')]:
                with self.subTest(field=field), self.assertRaises(BridgeError):
                    manual_rule(b, {**self.request, field: value}, self.issue)
            bad = copy.deepcopy(self.issue); bad['fields']['status']['name'] = '未允许状态'
            with self.assertRaises(BridgeError):manual_rule(b, self.request, bad)

    def test_started_coding_accepts_matching_test_report_without_completion_report(self):
        with tempfile.TemporaryDirectory() as root:
            folder = Path(root) / 'feature-ATSES-534685'
            folder.mkdir()
            details = dict(workflow='jira-feature-dev', state_path=str(folder / 'state.json'),
                           jira_fingerprint=jira_fingerprint(self.issue))
            self.issue['fields']['attachment'].append({'filename': folder.name + '-completedArtifacts.zip'})
            bridge = Mock()
            report = folder / 'test-execution-report.md'
            report.write_bytes(b'41 passed')
            output = io.BytesIO()
            with zipfile.ZipFile(output, 'w') as archive:
                archive.write(report, folder.name + '/' + report.name)
            bridge.read_jira_archive.return_value = output.getvalue()
            self.assertTrue(matches_registered_input(bridge, self.issue, details, True))
            self.assertFalse(matches_registered_input(bridge, self.issue, details, False))
            report.write_bytes(b'40 passed')
            self.assertFalse(matches_registered_input(bridge, self.issue, details, True))

    def test_started_design_accepts_only_matching_local_output_and_unchanged_inputs(self):
        with tempfile.TemporaryDirectory() as root, patch('seats.check'), patch('jira_dispatch.rule_for', return_value=self.rule):
            key = self.request['jira_key']
            folder = Path(root) / ('design-' + key)
            folder.mkdir()
            self.rule.update(readyStatuses=['待受理'], issueTypes=['系统设计'])
            fields = self.issue['fields']
            fields['issuetype']['name'] = '系统设计'
            fields['status']['name'] = '处理中'
            details = dict(workflow='design', intake_task_id='task', seat_rule_intake=True,
                           project_id='project', repository_management='harness',
                           state_path=str(folder/'state.json'), jira_fingerprint=jira_fingerprint(self.issue))
            pilot = dict(task_id='task', jira_key=key, details=details, enabled=False)
            bridge = Mock(cfg={'company_id': 'company'})
            bridge.jira_issue.return_value = self.issue
            bridge.pc.request.return_value = {'companyId': 'company', 'projectId': 'project',
                                              'assigneeAdapterOverrides': {'useProjectWorkspace': False}}
            started = bridge.db.execute.return_value.fetchone
            started.return_value = None
            with self.assertRaisesRegex(BridgeError, '允许状态'):
                Bridge.validate_jira(bridge, pilot)
            started.return_value = (1,)
            self.assertEqual(Bridge.validate_jira(bridge, pilot), self.issue)
            output = io.BytesIO()
            with zipfile.ZipFile(output, 'w') as archive:
                for name in ['需求解析.md', '开发设计文档.md', '设计评审报告.md']:
                    (folder/name).write_bytes(b'local')
                    archive.writestr(folder.name + '/' + name, b'local')
            bridge.read_jira_archive.return_value = output.getvalue()
            fields['attachment'].append({'filename': folder.name + '-completedArtifacts.zip'})
            self.assertEqual(Bridge.validate_jira(bridge, pilot), self.issue)
            fields['attachment'].append({'filename': 'new-requirement.pdf'})
            with self.assertRaisesRegex(BridgeError, '需求或附件变化'):
                Bridge.validate_jira(bridge, pilot)
            fields['attachment'].pop()
            (folder/'开发设计文档.md').write_bytes(b'stale')
            with self.assertRaisesRegex(BridgeError, '需求或附件变化'):
                Bridge.validate_jira(bridge, pilot)

    def test_registered_pilot_continues_after_reassignment_and_clears_only_obsolete_error(self):
        b = Mock(); b.jira_issue.return_value = self.issue
        details = {'assignee': 'zhangzl', 'source_assignee': 'zhangzl', 'workflow': 'bugfix', 'jira_fingerprint': jira_fingerprint(self.issue), 'ready_statuses': ['修复中']}
        pilot = {'jira_key': 'ATSES-513404', 'details': details, 'last_error': 'Jira 经办人变化，需人工重新登记'}
        # Use the workflow mapping rather than coupling this test to a label.
        from pilot import TYPE_WORKFLOW
        details['workflow'] = TYPE_WORKFLOW['线上问题']
        with patch('seats.check'):
            self.assertEqual(Bridge.validate_jira(b, pilot), self.issue)
            b.update.assert_called_once_with('ATSES-513404', last_error=None)
            b.update.reset_mock()
            changed = copy.deepcopy(self.issue); changed['fields']['description'] = 'changed requirement'
            b.jira_issue.return_value = changed
            with self.assertRaisesRegex(BridgeError, '需求或附件变化'):
                Bridge.validate_jira(b, pilot)
            b.update.assert_not_called()

    def test_platform_queue_authority_does_not_depend_on_assignee(self):
        b = Mock(); b.platform_dispatches = {'task': 'grant'}
        p = {'task_id': 'task', 'details': {'platform_dispatch': True, 'assignee': 'chenjj1708', 'project_id': 'project', 'source_workspace_id': 'workspace'}}
        self.assertTrue(authorized(b, p, self.rule))
        self.assertFalse(authorized(b, p, {**self.rule, 'enabled': False}))
        self.assertTrue(authorized(b, p, {**self.rule, 'workspaceId': 'other'}))
        self.assertFalse(authorized(b, p, {**self.rule, 'projectId': 'other'}))
        b.platform_dispatches = {}
        self.assertFalse(authorized(b, p, self.rule))


if __name__ == '__main__':unittest.main()
