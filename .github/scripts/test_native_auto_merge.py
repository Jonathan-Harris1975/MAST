#!/usr/bin/env python3
"""Regression tests for exact-head native admission and the MAST hold policy."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

os.environ.setdefault("REPO", "Jonathan-Harris1975/MAST")
os.environ.setdefault("NATIVE_MERGE_TOKEN", "unit-test")
os.environ.setdefault("ADMISSION_TOKEN", "unit-test")

import autonomy_admission_check as admission_check  # noqa: E402
import native_auto_merge as native_merge  # noqa: E402
import native_merge_receipt as receipt_mod  # noqa: E402


class MastRenovateToolchainTests(unittest.TestCase):
    def setUp(self):
        from routine_dependency_admission import mast_renovate_toolchain_update
        self.update = mast_renovate_toolchain_update
        self.old = (
            "      - name: Set up Node.js for Renovate validation\n"
            "        uses: actions/setup-node@" + "a" * 40 + " # v7.2.0\n"
            "        with:\n"
            "          node-version: 24.22.3\n"
            "      - name: Prove malformed Renovate configuration fails strict validation\n"
            "        run: npm test\n"
        )
        self.new = self.old.replace("24.22.3", "24.24.0")

    def published(self, path):
        self.assertEqual(path, "/repos/nodejs/node/releases/tags/v24.24.0")
        return {"tag_name": "v24.24.0", "draft": False, "prerelease": False,
                "published_at": "2026-12-09T08:56:39Z"}

    def test_exact_historical_minor_update_is_routine(self):
        self.assertTrue(self.update(self.old, self.new, self.published))

    def test_published_major_update_is_routine(self):
        major = self.old.replace("24.22.3", "25.0.0")
        def published(path):
            self.assertEqual(path, "/repos/nodejs/node/releases/tags/v25.0.0")
            return {"tag_name": "v25.0.0", "draft": False, "prerelease": False,
                    "published_at": "2026-12-09T08:56:39Z"}
        self.assertTrue(self.update(self.old, major, published))

    def test_other_workflow_changes_and_unsafe_versions_are_not_routine(self):
        for changed in (
            self.old,
            self.old.replace("24.22.3", "24.21.0"),
            self.old.replace("24.22.3", "24"),
            self.old.replace("24.22.3", "24.24.0-rc.1"),
            self.new.replace("npm test", "npm start"),
            self.new.replace("with:", "permissions:"),
            self.new.replace("a" * 40, "b" * 40),
            self.new.replace("for Renovate validation", "for production deployment"),
            self.new + self.new,
        ):
            with self.subTest(changed=changed):
                self.assertFalse(self.update(self.old, changed, self.published))

    def test_draft_prerelease_missing_and_wrong_release_are_not_routine(self):
        for fields in (
            {"draft": True}, {"prerelease": True}, {"published_at": None}, {"tag_name": "v24.24.1"},
        ):
            with self.subTest(fields=fields):
                self.assertFalse(self.update(self.old, self.new,
                                             lambda path: {**self.published(path), **fields}))

    def test_full_admission_revalidates_current_head_and_blocks_holds(self):
        from routine_dependency_admission import MAST_RENOVATE_WORKFLOW, verified_routine_dependency_update
        repo = "Jonathan-Harris1975/MAST"
        base, head = "a" * 40, "b" * 40
        pr = {"number": 296, "state": "open", "draft": False, "user": {"login": "renovate[bot]"},
              "labels": [{"name": "dependency:auto-eligible"}],
              "base": {"sha": base, "ref": "main"},
              "head": {"sha": head, "ref": "renovate/node-24.x", "repo": {"full_name": repo}}}
        current = dict(pr)

        def read(path):
            if path.startswith("/repos/nodejs/node/"):
                return self.published(path)
            responses = {
                f"/repos/{repo}/compare/{base}...{head}": {
                    "merge_base_commit": {"sha": base},
                    "files": [{"filename": MAST_RENOVATE_WORKFLOW, "status": "modified"}],
                },
                f"/repos/{repo}/pulls/296": current,
                f"/repos/{repo}/commits/main": {"sha": base},
            }
            return responses[path]

        def tree(_get, _repo, revision):
            return {MAST_RENOVATE_WORKFLOW: {
                "type": "blob", "mode": "100644", "sha": revision,
                "text": self.old if revision == base else self.new,
            }}

        with (
            patch("routine_dependency_admission.tree", side_effect=tree),
            patch("routine_dependency_admission.read_blob", side_effect=lambda _g, _r, e: e["text"]),
        ):
            self.assertTrue(verified_routine_dependency_update(pr, [MAST_RENOVATE_WORKFLOW], read, repo, "main"))
            current["head"] = {**pr["head"], "sha": "c" * 40}
            self.assertFalse(verified_routine_dependency_update(pr, [MAST_RENOVATE_WORKFLOW], read, repo, "main"))
            current["head"] = pr["head"]
            current["labels"] = pr["labels"] + [{"name": "autonomy:human-hold"}]
            self.assertFalse(verified_routine_dependency_update(pr, [MAST_RENOVATE_WORKFLOW], read, repo, "main"))


class ExactHeadAdmissionTests(unittest.TestCase):
    @patch.dict(os.environ, {"REPO": "Jonathan-Harris1975/MAST"})
    @patch("autonomy_admission_check._request")
    def test_publishes_trusted_check_bound_to_pull_request_and_exact_sha(self, request):
        request.side_effect = [{"check_runs": []}, {"id": 1}, [], {}]
        sha = "a" * 40

        self.assertTrue(admission_check.set_admission_check(22, sha, "success", "verified"))

        method, path, payload = request.call_args_list[1].args
        self.assertEqual(method, "POST")
        self.assertEqual(path, "/repos/Jonathan-Harris1975/MAST/check-runs")
        self.assertEqual(payload["head_sha"], sha)
        self.assertEqual(payload["external_id"], f"trusted-autonomy-admission:22:{sha}")
        self.assertEqual(payload["name"], "Trusted autonomy admission")
        self.assertEqual(payload["conclusion"], "success")


class NativeAutoMergePolicyTests(unittest.TestCase):
    def setUp(self):
        self.node_id = "PR_node"
        self.sha = "b" * 40
        self.summary = {
            "number": 22,
            "node_id": self.node_id,
            "labels": [{"name": "autonomy:admitted"}],
        }
        self.pr = {
            "number": 22,
            "state": "open",
            "draft": False,
            "base": {"ref": "main"},
            "mergeable": True,
            "mergeable_state": "clean",
            "head": {"sha": self.sha},
            "labels": [{"name": "autonomy:admitted"}],
        }

    def test_mast_routine_admission_does_not_require_owner_review(self):
        with (
            patch.object(native_merge, "merge_request", return_value=None),
            patch.object(native_merge, "request", return_value=self.pr),
            patch.object(native_merge, "admission_check", return_value=(True, True)) as check,
            patch.object(native_merge, "enable") as enable,
        ):
            native_merge.reconcile(self.summary)

        check.assert_called_once_with(22, self.sha)
        enable.assert_called_once_with(self.node_id, 22, self.sha)

    def test_exact_head_admission_is_required(self):
        with (
            patch.object(native_merge, "merge_request", return_value=None),
            patch.object(native_merge, "request", return_value=self.pr),
            patch.object(native_merge, "admission_check", return_value=(False, True)),
            patch.object(native_merge, "enable") as enable,
        ):
            native_merge.reconcile(self.summary)

        enable.assert_not_called()

    def test_protected_clean_merge_retains_real_receipt(self):
        slug = "Jonathan-Harris1975/MAST"
        base = "e" * 40
        merge = "c" * 40
        producer_sha = "d" * 40
        pr = {
            "number": 22,
            "user": {"login": "renovate[bot]", "type": "Bot"},
            "base": {"ref": "main", "sha": base},
            "head": {"sha": self.sha, "repo": {"full_name": slug}},
            "merged": True,
            "merged_by": {"login": "github-actions[bot]", "type": "Bot"},
            "merge_commit_sha": merge,
            "state": "open", "draft": False, "mergeable": True,
            "mergeable_state": "clean",
            "labels": [{"name": "autonomy:admitted"}],
        }
        run = {
            "id": 6, "run_attempt": 1, "head_sha": self.sha,
            "head_repository": {"full_name": slug},
            "event": "pull_request", "status": "completed", "conclusion": "success",
            "actor": {"login": "renovate[bot]", "type": "Bot"},
            "triggering_actor": {"login": "renovate[bot]", "type": "Bot"},
            "path": ".github/workflows/ci.yml",
            "pull_requests": [{"number": 22, "head": {"sha": self.sha}}],
        }
        trigger = {"action": "completed", "workflow_run": run}
        context = {
            "GITHUB_EVENT_NAME": "workflow_run", "GITHUB_REF": "refs/heads/main",
            "GITHUB_SHA": producer_sha, "GITHUB_RUN_ATTEMPT": "1", "GITHUB_RUN_ID": "5",
            "GITHUB_WORKFLOW_REF": slug + "/" + receipt_mod.WORKFLOW + "@refs/heads/main",
            "GITHUB_REPOSITORY": slug,
        }
        result = {"merged": True, "sha": merge}
        with tempfile.TemporaryDirectory() as tmp:
            event_path = Path(tmp) / "event.json"
            event_path.write_text(json.dumps(trigger))
            output = Path(tmp) / "output"
            aggregate = Path(tmp) / receipt_mod.FILENAME

            # Exercise the real receipt path end to end: the caller hands the
            # fresh pre-merge PR and the merge result to the genuine
            # retain_direct_receipt, which builds the receipt from them.
            with patch.object(receipt_mod, "FILENAME", str(aggregate)), \
                 patch.object(receipt_mod.subprocess, "check_output",
                              return_value=producer_sha + "\n"), \
                 patch.dict(os.environ, {
                     **context, "GITHUB_EVENT_PATH": str(event_path),
                     "GITHUB_OUTPUT": str(output),
                 }, clear=False), \
                 patch.object(native_merge, "REPO", slug), \
                 patch.object(native_merge, "request", side_effect=[pr, result]), \
                 patch.object(native_merge, "admission_check", return_value=(True, True)), \
                 patch.object(native_merge, "required_admission_rule_active", return_value=True):
                self.assertEqual(
                    native_merge.protected_clean_merge(22, self.sha, "SQUASH"), "merged")

            written = json.loads(aggregate.read_text())
            self.assertEqual(written["pr_number"], 22)
            self.assertEqual(written["head_sha"], self.sha)
            self.assertEqual(written["merge_sha"], merge)
            self.assertEqual(written["producer_run_id"], 5)
            self.assertEqual(written["source_run_id"], 6)
            self.assertIn("receipt_name=" + receipt_mod.receipt_name(22, self.sha),
                          output.read_text())

    def test_human_hold_prevents_and_revokes_native_auto_merge(self):
        summary = {
            **self.summary,
            "labels": [
                {"name": "autonomy:admitted"},
                {"name": "autonomy:human-hold"},
            ],
        }
        active_request = {"enabledAt": "2026-10-13T00:00:00Z"}
        held_pr = {
            **self.pr,
            "labels": [*self.pr["labels"], {"name": "autonomy:human-hold"}],
        }
        with (
            patch.object(native_merge, "merge_request", return_value=active_request),
            patch.object(native_merge, "request", return_value=held_pr),
            patch.object(native_merge, "admission_check", return_value=(True, True)),
            patch.object(native_merge, "enable") as enable,
            patch.object(native_merge, "disable") as disable,
        ):
            native_merge.reconcile(summary)

        enable.assert_not_called()
        disable.assert_called_once_with(self.node_id)



class NativeAutoMergeTransientTests(unittest.TestCase):
    def test_unstable_graphql_result_defers_without_claiming_enablement(self):
        summary = {"number": 22, "node_id": "PR_node", "labels": [{"name": "autonomy:admitted"}]}
        sha = "a" * 40
        detail = {
            "state": "open", "draft": False, "base": {"ref": native_merge.DEFAULT_BRANCH},
            "mergeable": True, "head": {"sha": sha}, "labels": summary["labels"],
        }
        with (
            patch.object(native_merge, "merge_request", return_value=None),
            patch.object(native_merge, "merge_method", return_value="SQUASH"),
            patch.object(native_merge, "admission_check", return_value=(True, True)),
            patch.object(native_merge, "request", side_effect=[
                detail,
                {"errors": [{"message": "Pull request is in unstable status"}]},
            ]) as request,
            patch("builtins.print") as log,
        ):
            native_merge.reconcile(summary)
        self.assertEqual(request.call_count, 2)
        log.assert_called_once_with("Deferred native auto-merge for admitted PR #22; awaiting GitHub reconciliation.")

    def test_permission_error_is_not_hidden_even_if_unstable_error_is_also_present(self):
        errors = [{"message": "Pull request is in unstable status"}, {"message": "Permission denied"}]
        with (
            patch.object(native_merge, "merge_method", return_value="SQUASH"),
            patch.object(native_merge, "request", return_value={"errors": errors}),
        ):
            with self.assertRaisesRegex(RuntimeError, "Permission denied"):
                native_merge.enable("PR_node", 22, "a" * 40)

    def test_enablement_requires_successful_github_response(self):
        with (
            patch.object(native_merge, "merge_method", return_value="SQUASH"),
            patch.object(native_merge, "request", side_effect=[
                {"data": {"enablePullRequestAutoMerge": {"pullRequest": {"number": 22}}}},
                {"data": {"enablePullRequestAutoMerge": None}},
            ]),
        ):
            self.assertEqual(native_merge.enable("PR_node", 22, "a" * 40), "armed")
            with self.assertRaisesRegex(RuntimeError, "did not confirm"):
                native_merge.enable("PR_node", 22, "a" * 40)

if __name__ == "__main__":
    unittest.main()
