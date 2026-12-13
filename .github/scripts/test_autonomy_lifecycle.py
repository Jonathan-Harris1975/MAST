"""Regression checks for repair retirement; all GitHub writes are mocked."""
import copy
import inspect
import json
import os
from pathlib import Path
import unittest
import native_auto_merge
from unittest.mock import patch

os.environ.setdefault("GH_TOKEN", "unit-test")
os.environ.setdefault("GITHUB_REPOSITORY", "owner/repo")

import branch_pr_automation as branch_controller  # noqa: E402
import trusted_automation as automation  # noqa: E402


class RoutineUnitTestRiskClassificationTests(unittest.TestCase):
    def test_regular_unit_tests_are_low_risk_but_security_tests_stay_high_risk(self):
        with patch.object(automation, "REPO", "Jonathan-Harris1975/AIMS"):
            self.assertFalse(automation.sensitive_file("tests/unit/test_routes.py"))
            self.assertFalse(automation.sensitive_file("test/widgets/widget.test.ts"))
            self.assertTrue(automation.sensitive_file("tests/security/test_policy.py"))
            self.assertTrue(automation.sensitive_file("tests/test_auth.py"))


class RepairRetirementTests(unittest.TestCase):
    def setUp(self):
        self.current = "a" * 40
        self.pr = {
            "number": 1,
            "state": "open",
            "title": "[autonomy] Repair CI failure (123)",
            "user": {"login": "repair[bot]"},
            "head": {"ref": "autonomy/repair-123", "repo": {"full_name": "owner/repo"}},
            "base": {"ref": "main"},
            "labels": [{"name": "autonomy:repair"}],
            "body": f"Failed commit: `{self.current}`",
        }
        for name, value in {"REPO": "owner/repo", "REPAIR_APP_LOGIN": "repair[bot]", "DEFAULT_BRANCH": "main"}.items():
            self.enterContext(patch.object(automation, name, value))
        self.enterContext(patch.object(automation, "get", return_value={"commit": {"sha": self.current}}))
        self.write = self.enterContext(patch.object(automation, "request"))
        self.labels = self.enterContext(patch.object(automation, "add_labels"))
        self.delete = self.enterContext(patch.object(automation, "delete"))
        self.enterContext(patch.object(automation, "log"))

    def retire(self):
        automation.reconcile_stale_carriers([copy.deepcopy(self.pr)])

    def test_current_unresolved_carrier_remains_open(self):
        self.retire()
        self.write.assert_not_called()

    def test_current_human_hold_remains_open(self):
        self.pr["labels"].append({"name": "autonomy:human-hold"})
        self.retire()
        self.write.assert_not_called()
        self.delete.assert_not_called()

    def test_obsolete_carrier_closes_even_at_current_sha(self):
        self.pr["labels"].append({"name": "autonomy:obsolete"})
        self.retire()
        self.write.assert_called_once_with("PATCH", "/repos/owner/repo/pulls/1", {"state": "closed"})
        self.delete.assert_called_once_with("/repos/owner/repo/issues/1/labels/autonomy%3Arepair", expected=(200, 204))

    def test_retirement_retries_after_active_label_was_removed(self):
        self.pr["labels"] = [{"name": "autonomy:superseded"}]
        self.retire()
        self.write.assert_called_once()

    def test_stale_carrier_is_labelled_and_closed(self):
        self.pr["body"] = f"Failed commit: `{'b' * 40}`"
        self.retire()
        self.labels.assert_called_once_with(1, ["autonomy:obsolete"])
        self.write.assert_called_once()

    def test_impostor_and_implementation_are_never_retired(self):
        self.pr["labels"].append({"name": "autonomy:obsolete"})
        self.pr["user"]["login"] = "another-user"
        self.retire()
        self.pr["user"]["login"] = "repair[bot]"
        self.pr["head"]["ref"] = "implementation/fix"
        self.retire()
        self.write.assert_not_called()

    def test_fork_carrier_is_never_retired(self):
        self.pr["labels"].append({"name": "autonomy:obsolete"})
        self.pr["head"]["repo"]["full_name"] = "fork/repo"
        self.retire()
        self.write.assert_not_called()

    def test_failed_close_keeps_active_labels_for_retry(self):
        self.pr["labels"].append({"name": "autonomy:obsolete"})
        self.write.side_effect = RuntimeError("simulated unavailable API")
        with self.assertRaises(RuntimeError):
            self.retire()
        self.delete.assert_not_called()


class ManagedBranchOwnershipTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(automation, "set_admission_check"))
        self.sha = "c" * 40
        self.pr = {
            "number": 22,
            "state": "open",
            "draft": False,
            "title": "Implement requested change",
            "user": {"login": "repair[bot]"},
            "head": {
                "ref": "codex/requested-change",
                "sha": self.sha,
                "repo": {"full_name": "owner/repo"},
            },
            "base": {"ref": "main"},
            "labels": [{"name": "automation:branch-pr"}],
            "body": "",
        }
        for name, value in {
            "REPO": "owner/repo",
            "REPAIR_APP_LOGIN": "repair[bot]",
            "DEFAULT_BRANCH": "main",
        }.items():
            self.enterContext(patch.object(automation, name, value))
        self.enterContext(patch.object(automation, "log"))

    def test_branch_controller_has_no_merge_authority(self):
        source = inspect.getsource(branch_controller)
        self.assertNotIn("enablePullRequestAutoMerge", source)
        self.assertNotIn("disablePullRequestAutoMerge", source)
        self.assertNotIn('gh", "pr", "merge', source)

    def test_managed_branch_pr_is_admitted_to_github_native_auto_merge_after_green_checks(self):
        admit = self.enterContext(patch.object(automation, "admit_to_github_native_auto_merge"))
        approve = self.enterContext(patch.object(automation, "approve_pr"))
        self.enterContext(
            patch.object(automation, "pr_files", return_value=["docs/runbook.md"])
        )
        self.enterContext(
            patch.object(
                automation,
                "all_required_checks_green",
                return_value=(True, "green"),
            )
        )
        self.enterContext(
            patch.object(automation, "current_head_unchanged", return_value=self.pr)
        )

        automation.reconcile_pr(copy.deepcopy(self.pr))

        admit.assert_called_once_with(22)
        approve.assert_not_called()

    def test_managed_branch_pr_touching_governance_gets_human_hold(self):
        hold = self.enterContext(patch.object(automation, "require_operator_risk_approval", return_value=True))
        admit = self.enterContext(patch.object(automation, "admit_to_github_native_auto_merge"))
        self.enterContext(
            patch.object(
                automation,
                "pr_files",
                return_value=[".github/workflows/security.yml"],
            )
        )

        automation.reconcile_pr(copy.deepcopy(self.pr))

        hold.assert_called_once()
        admit.assert_not_called()

    def test_managed_branch_pr_cannot_rewrite_admission_controller(self):
        hold = self.enterContext(patch.object(automation, "require_operator_risk_approval", return_value=True))
        admit = self.enterContext(patch.object(automation, "admit_to_github_native_auto_merge"))
        self.enterContext(
            patch.object(
                automation,
                "pr_files",
                return_value=[".github/scripts/trusted_automation.py"],
            )
        )

        automation.reconcile_pr(copy.deepcopy(self.pr))

        hold.assert_called_once()
        admit.assert_not_called()


class ProductionGovernanceProtectionTests(unittest.TestCase):
    def test_contract_is_sensitive_and_kilo_cannot_mutate_it(self):
        path = ".github/production-governance.json"
        self.assertTrue(automation.sensitive_file(path))
        root = Path(__file__).resolve().parents[2]
        policy = json.loads((root / "kilo.jsonc").read_text(encoding="utf-8"))
        for tool in ("edit", "write", "apply_patch"):
            self.assertEqual(policy["permission"][tool][path], "deny")



    def test_main_repair_reserves_marker_before_kilo_and_acknowledges_after(self):
        root = Path(__file__).resolve().parents[1]
        workflow = (root / "workflows/autonomous-repair.yml").read_text(encoding="utf-8")
        start = workflow.index("dispatch_kilo() {")
        end = workflow.index('\n\n          if [ "$RUN_CONCLUSION"', start)
        dispatch = workflow[start:end]
        for operation in ("gh api --method POST", 'status="$(curl', "gh api --method PATCH"):
            self.assertIn(operation, dispatch)
        reservation = dispatch.index("gh api --method POST")
        request = dispatch.index('status="$(curl')
        acknowledgement = dispatch.rindex("gh api --method PATCH")
        self.assertLess(reservation, request)
        self.assertLess(request, acknowledgement)
        self.assertIn('--field body="$marker', dispatch)
        self.assertIn("--jq '.id'", dispatch)
        self.assertIn("dispatch-state: pending", dispatch)
        self.assertIn("dispatch-state: accepted", dispatch)
        self.assertIn("dispatch-state: rejected-http-$status", dispatch)
        self.assertIn('rejected_attempts" -ge 2', dispatch)
        self.assertEqual(dispatch.count("for patch_attempt in 1 2; do"), 2)
        self.assertIn("pending marker remains to suppress duplicates", dispatch)



class NativeAutoMergeCurrentLabelTests(unittest.TestCase):
    def test_fresh_hold_label_blocks_auto_merge_enable(self):
        summary = {
            "number": 7,
            "labels": [{"name": "autonomy:admitted"}],
            "node_id": "PR_node_7",
        }
        detail = {
            "state": "open",
            "draft": False,
            "base": {"ref": "main"},
            "head": {"sha": "a" * 40},
            "mergeable": True,
            "labels": [
                {"name": "autonomy:admitted"},
                {"name": "autonomy:human-hold"},
            ],
        }
        with (
            patch.object(native_auto_merge, "merge_request", return_value=None),
            patch.object(native_auto_merge, "request", return_value=detail),
            patch.object(native_auto_merge, "admission_check", return_value=(True, True)),
            patch.object(native_auto_merge, "enable") as enable,
        ):
            native_auto_merge.reconcile(summary)
        enable.assert_not_called()

    def test_risk_approval_label_blocks_auto_merge_enable(self):
        summary = {
            "number": 7,
            "labels": [{"name": "autonomy:admitted"}],
            "node_id": "PR_node_7",
        }
        detail = {
            "state": "open",
            "draft": False,
            "base": {"ref": "main"},
            "head": {"sha": "a" * 40},
            "mergeable": True,
            "labels": [
                {"name": "autonomy:admitted"},
                {"name": "autonomy:risk-approval-required"},
            ],
        }
        with (
            patch.object(native_auto_merge, "merge_request", return_value=None),
            patch.object(native_auto_merge, "request", return_value=detail),
            patch.object(native_auto_merge, "admission_check", return_value=(True, True)),
            patch.object(native_auto_merge, "enable") as enable,
        ):
            native_auto_merge.reconcile(summary)
        enable.assert_not_called()

    def test_removed_admission_label_preserves_user_owned_auto_merge(self):
        summary = {
            "number": 7,
            "labels": [{"name": "autonomy:admitted"}],
            "node_id": "PR_node_7",
        }
        detail = {
            "state": "open",
            "draft": False,
            "base": {"ref": "main"},
            "head": {"sha": "a" * 40},
            "mergeable": True,
            "labels": [],
        }
        active = {"enabledAt": "2026-01-01T00:00:00Z", "mergeMethod": "SQUASH"}
        with (
            patch.object(native_auto_merge, "merge_request", return_value=active),
            patch.object(native_auto_merge, "request", return_value=detail),
            patch.object(native_auto_merge, "admission_check", return_value=(False, True)),
            patch.object(native_auto_merge, "disable") as disable,
        ):
            native_auto_merge.reconcile(summary)
        disable.assert_not_called()

    def test_uncomputed_mergeability_preserves_existing_auto_merge(self):
        summary = {
            "number": 7,
            "labels": [{"name": "autonomy:admitted"}],
            "node_id": "PR_node_7",
        }
        detail = {
            "state": "open",
            "draft": False,
            "base": {"ref": "main"},
            "head": {"sha": "a" * 40},
            "mergeable": None,
            "labels": [{"name": "autonomy:admitted"}],
        }
        active = {"enabledAt": "2026-01-01T00:00:00Z", "mergeMethod": "SQUASH"}
        with (
            patch.object(native_auto_merge, "merge_request", return_value=active),
            patch.object(native_auto_merge, "request", return_value=detail),
            patch.object(native_auto_merge, "admission_check", return_value=(True, True)),
            patch.object(native_auto_merge, "enable") as enable,
            patch.object(native_auto_merge, "disable") as disable,
        ):
            native_auto_merge.reconcile(summary)
        enable.assert_not_called()
        disable.assert_not_called()

    def test_admission_evidence_from_another_pr_does_not_count(self):
        sha = "a" * 40
        statuses = [{
            "context": native_auto_merge.ADMISSION_CHECK,
            "target_url": "https://github.com/owner/repo/pull/99",
            "state": "success",
            "created_at": "2026-10-25T21:00:00Z",
            "creator": {"login": "github-actions[bot]"},
        }]
        with (
            patch.object(native_auto_merge, "REPO", "owner/repo"),
            patch.object(native_auto_merge, "request", return_value=statuses),
        ):
            self.assertEqual(native_auto_merge.admission_check(7, sha), (False, False))

    def test_exact_pr_successful_status_counts_for_admission(self):
        sha = "a" * 40
        statuses = [{
            "context": native_auto_merge.ADMISSION_CHECK,
            "target_url": "https://github.com/owner/repo/pull/7",
            "state": "success",
            "created_at": "2026-10-25T21:00:00Z",
            "creator": {"login": "github-actions[bot]"},
        }]
        with (
            patch.object(native_auto_merge, "REPO", "owner/repo"),
            patch.object(native_auto_merge, "request", return_value=statuses),
        ):
            self.assertEqual(native_auto_merge.admission_check(7, sha), (True, True))
    def test_open_pr_listing_fails_closed_at_safety_limit(self):
        page = [{"number": number} for number in range(100)]
        with patch.object(native_auto_merge, "request", side_effect=[page] * 10) as request:
            with self.assertRaisesRegex(RuntimeError, "1,000-item safety limit"):
                native_auto_merge.pages("/repos/owner/repo/pulls?state=open")
        self.assertEqual(request.call_count, 10)


    def test_native_merge_method_uses_a_strategy_enabled_by_repo(self):
        with patch.object(
            native_auto_merge,
            "request",
            return_value={"allow_squash_merge": False, "allow_merge_commit": True, "allow_rebase_merge": True},
        ):
            self.assertEqual(native_auto_merge.merge_method(), "MERGE")


class RiskApprovalPolicyTests(unittest.TestCase):
    def setUp(self):
        self.sha = "a" * 40
        self.review_path = "/repos/owner/repo/pulls/42/reviews?per_page=100&page=1"
        self.comments_path = "/repos/owner/repo/issues/42/comments?per_page=100&page=1"

    def test_allowlist_is_narrow_and_unknown_or_security_paths_hold(self):
        self.assertFalse(automation.sensitive_file("docs/runbook.md"))
        if automation.REPO.rsplit("/", 1)[-1] == "IRS":
            self.assertFalse(automation.sensitive_file("public/status.css"))
        self.assertTrue(automation.sensitive_file(".github/workflows/ci.yml"))
        self.assertTrue(automation.sensitive_file("unclassified/new-file.py"))

    def test_recent_owner_review_for_exact_head_is_accepted(self):
        from datetime import datetime, timezone
        now = datetime.now(timezone.utc).isoformat()
        with patch.object(automation, "REPO", "owner/repo"), patch.object(
            automation, "get",
            side_effect=[
                [{"user": {"login": "owner"}, "state": "APPROVED", "commit_id": self.sha, "submitted_at": now}],
                [],
            ],
        ):
            self.assertTrue(automation.has_operator_risk_approval(42, self.sha))

    def test_expired_or_wrong_head_owner_review_is_rejected(self):
        from datetime import datetime, timedelta, timezone
        old = (datetime.now(timezone.utc) - timedelta(days=8)).isoformat()
        for commit_id, submitted_at in ((self.sha, old), ("b" * 40, datetime.now(timezone.utc).isoformat())):
            with self.subTest(commit_id=commit_id, submitted_at=submitted_at), patch.object(
                automation, "REPO", "owner/repo"
            ), patch.object(
                automation, "get",
                side_effect=[
                    [{"user": {"login": "owner"}, "state": "APPROVED", "commit_id": commit_id, "submitted_at": submitted_at}],
                    [],
                ],
            ):
                self.assertFalse(automation.has_operator_risk_approval(42, self.sha))

    def test_unapproved_risky_pr_loses_admission_and_is_held(self):
        pr = {
            "number": 42,
            "head": {"sha": self.sha},
            "labels": [{"name": "autonomy:admitted"}],
        }
        with (
            patch.object(automation, "REPO", "owner/repo"),
            patch.object(automation, "has_operator_risk_approval", return_value=False),
            patch.object(automation, "add_labels") as add,
            patch.object(automation, "remove_label") as remove,
            patch.object(automation, "comment"),
            patch.object(automation, "log"),
        ):
            held = automation.require_operator_risk_approval(
                pr, [".github/workflows/ci.yml"], "managed branch"
            )
        self.assertTrue(held)
        add.assert_called_once_with(42, [automation.RISK_APPROVAL_LABEL])
        remove.assert_called_once_with(42, "autonomy:admitted")



    def test_exact_head_approval_comment_expires_after_seven_days(self):
        from datetime import datetime, timedelta, timezone
        fresh = datetime.now(timezone.utc).isoformat()
        stale = (datetime.now(timezone.utc) - timedelta(days=8)).isoformat()
        for timestamp, expected in ((fresh, True), (stale, False)):
            with self.subTest(timestamp=timestamp), patch.object(
                automation, "REPO", "owner/repo"
            ), patch.object(
                automation, "get",
                side_effect=[
                    [],
                    [{"user": {"login": "owner"}, "body": f"/risk-approve {self.sha}", "created_at": timestamp}],
                ],
            ):
                self.assertEqual(automation.has_operator_risk_approval(42, self.sha), expected)


class DeterministicFailureRoutingTests(unittest.TestCase):
    def test_repository_defects_and_operational_failures_are_distinct(self):
        from kilo_failure_classifier import repairable_failed_steps
        code = ["Run ruff lint", "Run eslint lint", "Verify pinned Node/npm toolchain",
                "Run pytest", "Build Cloudflare worker bundle", "Run CodeQL security analysis",
                "Run actionlint", "Validate Renovate dependency config"]
        operations = ["Set up Python", "Install dependencies", "Upload test artifact",
                      "Runner lost communication", "Check account quota", "Mint deployment token",
                      "autofix", "Wait for deployment", "External service unavailable"]
        self.assertEqual(repairable_failed_steps(code + operations), code)

    def test_job_context_does_not_suppress_or_create_repair(self):
        import importlib
        with patch.dict(os.environ, {"GITHUB_EVENT_NAME": "workflow_run",
                                     "DEFAULT_BRANCH": "main", "GITHUB_REPOSITORY": "owner/repo",
                                     "GH_TOKEN": "unit-test"}):
            router = importlib.import_module("pr_repair_router")
        jobs = [{"name": "Lint, type and security checks", "conclusion": "failure",
                 "steps": [{"name": "Run ruff", "conclusion": "failure"},
                           {"name": "Set up Python", "conclusion": "failure"}]},
                {"name": "Setup and build", "conclusion": "failure",
                 "steps": [{"name": "Run pytest", "conclusion": "failure"}]},
                {"name": "Unit tests", "conclusion": "success",
                 "steps": [{"name": "Run pytest", "conclusion": "failure"}]}]
        with patch.object(router, "api", return_value={"jobs": jobs}):
            self.assertEqual(router.failed_run_steps(17), [
                "Lint, type and security checks: Run ruff", "Setup and build: Run pytest"])


class RoutineActionAdmissionTests(unittest.TestCase):
    def test_action_pin_only_update_boundary(self):
        from routine_action_admission import action_pin_updates
        old = "      - uses: actions/setup-node@" + "a" * 40 + " # v7.0.0\n"
        new = "      - uses: actions/setup-node@" + "b" * 40 + " # v7.1.0\n"
        self.assertEqual(action_pin_updates(old, new), {("actions/setup-node", "v7.1.0", "b" * 40)})
        for changed in (
            new.replace("v7.1.0", "v8.0.0"),
            new.replace("v7.1.0", "v6.9.0"),
            new.replace("actions/setup-node", "other/setup-node"),
            new.replace("b" * 40, "main"),
            new + "      permissions: write-all\n",
            new.replace("      - ", "        - "),
        ):
            self.assertIsNone(action_pin_updates(old, changed))

    def test_wrong_or_unverified_upstream_tag_is_rejected(self):
        from routine_action_admission import tag_matches
        self.assertFalse(tag_matches(lambda _: {"object": {"type": "commit", "sha": "a" * 40}}, "actions/setup-node", "v7.1.0", "b" * 40))
        self.assertTrue(tag_matches(lambda _: {"object": {"type": "commit", "sha": "b" * 40}}, "actions/setup-node", "v7.1.0", "b" * 40))

    def test_non_renovate_or_non_workflow_never_fetches_evidence(self):
        from routine_action_admission import verified_routine_action_update
        repo = "owner/repo"
        pr = {"number": 1, "state": "open", "user": {"login": "renovate[bot]"},
              "labels": [{"name": "dependency:auto-eligible"}],
              "head": {"sha": "b" * 40, "ref": "renovate/action", "repo": {"full_name": repo}},
              "base": {"sha": "a" * 40, "ref": "main"}}
        def no_api(_):
            self.fail("Untrusted changes must not enter the routine lane")
        self.assertFalse(verified_routine_action_update(pr, ["package.json"], no_api, repo, "main"))
        pr["user"]["login"] = "untrusted-bot"
        self.assertFalse(verified_routine_action_update(pr, [".github/workflows/ci.yml"], no_api, repo, "main"))


class RoutineActionEvidenceTests(unittest.TestCase):
    def test_complete_evidence_and_fail_closed_cases(self):
        import base64
        from routine_action_admission import verified_routine_action_update
        repo = "owner/repo"
        base, head = "a" * 40, "b" * 40
        old_pin, new_pin = "c" * 40, "d" * 40
        path = ".github/workflows/ci.yml"
        pr = {"number": 1, "state": "open", "user": {"login": "renovate[bot]"},
              "labels": [{"name": "dependency:auto-eligible"}],
              "head": {"sha": head, "ref": "renovate/actions-setup-node-7.x",
                       "repo": {"full_name": repo}},
              "base": {"sha": base, "ref": "main"}}

        def fixture():
            prefix = f"/repos/{repo}"
            result = {
                f"{prefix}/compare/{base}...{head}": {
                    "merge_base_commit": {"sha": base},
                    "files": [{"filename": path, "status": "modified"}],
                },
                f"{prefix}/pulls/1": copy.deepcopy(pr),
                "/repos/actions/setup-node/git/ref/tags/v7.1.0": {
                    "object": {"type": "commit", "sha": new_pin},
                },
            }
            for commit, name, pin, tag in ((base, "before", old_pin, "v7.0.0"),
                                           (head, "after", new_pin, "v7.1.0")):
                result[f"{prefix}/git/commits/{commit}"] = {"tree": {"sha": name + "-root"}}
                result[f"{prefix}/git/trees/{name}-root"] = {
                    "tree": [{"path": ".github", "type": "tree", "mode": "040000", "sha": name + "-gh"}]}
                result[f"{prefix}/git/trees/{name}-gh"] = {
                    "tree": [{"path": "workflows", "type": "tree", "mode": "040000", "sha": name + "-wf"}]}
                result[f"{prefix}/git/trees/{name}-wf"] = {
                    "tree": [{"path": "ci.yml", "type": "blob", "mode": "100644", "sha": name + "-blob"}]}
                content = f"      - uses: actions/setup-node@{pin} # {tag}\n"
                result[f"{prefix}/git/blobs/{name}-blob"] = {
                    "encoding": "base64", "size": len(content),
                    "content": base64.b64encode(content.encode()).decode()}
            return result

        evidence = fixture()
        self.assertTrue(verified_routine_action_update(pr, [path], evidence.__getitem__, repo, "main"))
        for reason in ("base moved", "extra file", "new tag mismatch", "hold", "symlink"):
            evidence = fixture()
            prefix = f"/repos/{repo}"
            if reason == "base moved":
                evidence[f"{prefix}/pulls/1"]["base"]["sha"] = "e" * 40
            elif reason == "extra file":
                evidence[f"{prefix}/compare/{base}...{head}"]["files"].append(
                    {"filename": "package.json", "status": "modified"})
            elif reason == "new tag mismatch":
                evidence["/repos/actions/setup-node/git/ref/tags/v7.1.0"]["object"]["sha"] = old_pin
            elif reason == "hold":
                evidence[f"{prefix}/pulls/1"]["labels"].append({"name": "autonomy:human-hold"})
            else:
                evidence[f"{prefix}/git/trees/after-wf"]["tree"][0]["mode"] = "120000"
            with self.subTest(reason=reason):
                if reason == "symlink":
                    with self.assertRaises(ValueError):
                        verified_routine_action_update(pr, [path], evidence.__getitem__, repo, "main")
                else:
                    self.assertFalse(verified_routine_action_update(pr, [path], evidence.__getitem__, repo, "main"))


class RoutineDependencyAdmissionTests(unittest.TestCase):
    def test_manifest_version_only_boundary(self):
        from routine_dependency_admission import manifest_update
        old = {"dependencies": {"example": "^1.2.3"}, "engines": {"node": "24.21.0"},
               "scripts": {"test": "node --test"}}
        new = copy.deepcopy(old)
        new["dependencies"]["example"] = "^1.3.0"
        new["engines"]["node"] = "24.22.3"
        self.assertTrue(manifest_update(old, new))
        major = copy.deepcopy(old)
        major["dependencies"]["example"] = "^2.0.0"
        major["engines"]["node"] = "25.0.0"
        self.assertTrue(manifest_update(old, major))
        for k, value in (
            ("dependencies", {"example": "https://example.com/package.tgz"}),
            ("dependencies", {"example": "^1.3.0", "new": "1.0.0"}),
            ("scripts", {"test": "true"}),
        ):
            altered = copy.deepcopy(new)
            altered[k] = value
            self.assertFalse(manifest_update(old, altered))

    def test_python_pin_and_hash_boundaries(self):
        from routine_dependency_admission import requirements_update
        a, b = "a" * 64, "b" * 64
        old = f"example==1.2.3 \\\n    --hash=sha256:{a}\n"
        new = f"example==1.3.0 \\\n    --hash=sha256:{b}\n"
        self.assertTrue(requirements_update(old, new))
        self.assertTrue(requirements_update(old, new.replace("1.3.0", "2.0.0")))
        self.assertFalse(requirements_update(old, new.replace("1.3.0", "1.2.3")))
        self.assertFalse(requirements_update(old, "example==1.3.0\n"))
        self.assertTrue(requirements_update("litellm==1.103.2\n", "litellm==1.104.0\n"))
        self.assertFalse(requirements_update(old, new + "extra==1.0.0\n"))
        with self.assertRaises(ValueError):
            requirements_update(old, new + "--index-url https://example.com\n")

    def test_npm_lock_registry_and_lifecycle_boundaries(self):
        import base64
        from routine_dependency_admission import npm_lock_update
        def entry(v, byte):
            return {"version": v, "resolved": f"https://registry.npmjs.org/example/-/example-{v}.tgz",
                    "integrity": "sha512-" + base64.b64encode(bytes([byte]) * 64).decode()}
        old = {"lockfileVersion": 3, "packages": {"": {"dependencies": {"example": "^1.2.3"}},
                                                "node_modules/example": entry("1.2.3", 1)}}
        new = copy.deepcopy(old)
        new["packages"][""]["dependencies"]["example"] = "^1.3.0"
        new["packages"]["node_modules/example"] = entry("1.3.0", 2)
        manifest = {"dependencies": {"example": "^1.3.0"}}
        self.assertTrue(npm_lock_update(old, new, manifest))
        for field, val in (("resolved", "https://example.com/package.tgz"), ("hasInstallScript", True),
                           ("integrity", old["packages"]["node_modules/example"]["integrity"]),
                           ("bin", {"example": "malicious.js"})):
            altered = copy.deepcopy(new)
            altered["packages"]["node_modules/example"][field] = val
            self.assertFalse(npm_lock_update(old, altered, manifest))
        altered = copy.deepcopy(new)
        altered["packages"]["node_modules/new"] = entry("1.0.0", 3)
        self.assertFalse(npm_lock_update(old, altered, manifest))

    def test_exact_head_and_complete_tree_required(self):
        import base64
        from routine_dependency_admission import verified_routine_dependency_update
        repo, b, h = "owner/HIVE", "a" * 40, "b" * 40
        pr = {"number": 1, "state": "open", "user": {"login": "renovate[bot]"},
              "labels": [{"name": "dependency:auto-eligible"}],
              "head": {"sha": h, "ref": "renovate/example", "repo": {"full_name": repo}},
              "base": {"sha": b, "ref": "main"}}
        paths = ["requirements.in", "requirements.txt"]
        prefix = f"/repos/{repo}"
        def fixture():
            result = {f"{prefix}/compare/{b}...{h}": {
                "merge_base_commit": {"sha": b}, "files": [{"filename": p, "status": "modified"} for p in paths]},
                f"{prefix}/pulls/1": copy.deepcopy(pr), f"{prefix}/commits/main": {"sha": b}}
            for sha, label, version in ((b, "old", "1.2.3"), (h, "new", "1.3.0")):
                root = label + "-root"
                result[f"{prefix}/git/commits/{sha}"] = {"tree": {"sha": root}}
                entries = []
                for i, p in enumerate(paths):
                    blob = f"{label}-{i}"
                    value = f"example=={version}\n".encode()
                    entries.append({"path": p, "sha": blob, "type": "blob", "mode": "100644"})
                    result[f"{prefix}/git/blobs/{blob}"] = {"encoding": "base64", "size": len(value),
                                                           "content": base64.b64encode(value).decode()}
                result[f"{prefix}/git/trees/{root}?recursive=1"] = {"tree": entries}
            return result
        evidence = fixture()
        self.assertTrue(verified_routine_dependency_update(pr, paths, evidence.__getitem__, repo, "main"))
        evidence[f"{prefix}/commits/main"]["sha"] = "c" * 40
        self.assertFalse(verified_routine_dependency_update(pr, paths, evidence.__getitem__, repo, "main"))
        evidence = fixture()
        evidence[f"{prefix}/git/trees/new-root?recursive=1"]["tree"].append(
            {"path": "scripts/unsafe.py", "sha": "x", "mode": "100644", "type": "blob"})
        self.assertFalse(verified_routine_dependency_update(pr, paths, evidence.__getitem__, repo, "main"))
        evidence = fixture()
        evidence[f"{prefix}/pulls/1"]["labels"].append({"name": "autonomy:human-hold"})
        self.assertFalse(verified_routine_dependency_update(pr, paths, evidence.__getitem__, repo, "main"))


if __name__ == "__main__":
    unittest.main()


class KiloControlPlaneProtectionTests(unittest.TestCase):
    def test_kilo_cannot_change_project_overrides_or_its_repair_contract(self):
        root = Path(__file__).resolve().parents[2]
        policy = json.loads((root / "kilo.jsonc").read_text(encoding="utf-8"))
        protected = (
            ".kilo/**",
            ".kilocode/**",
            ".github/kilo-machine-repair-contract.md",
        )
        for tool in ("edit", "write", "apply_patch"):
            rules = policy["permission"][tool]
            for pattern in protected:
                self.assertEqual(rules[pattern], "deny")
                self.assertLess(list(rules).index("*"), list(rules).index(pattern))
