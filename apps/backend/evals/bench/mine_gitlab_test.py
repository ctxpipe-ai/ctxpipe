"""Tests of the GitLab pull (CTX-1912): python3 -m unittest mine_gitlab_test

The tests write the answers of gitlab.com into the cache folder of the client.
The client has a budget of 0 requests, so the pull reads only the cache.
"""

import collections
import hashlib
import json
import os
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

import mine_gitlab
import mine_gitlab_tasks
from gitlab_api import GRAPHQL, TryLater
from mine_gitlab import GROUP_EPICS, MERGE_REQUESTS, MERGE_REQUESTS_BY_IID, MORE_MR_DISCUSSIONS, Puller, jobs_of, pull_closure

PATH = "gitlab-org/charts/gitlab"


def discussions(first, count, has_next, cursor):
    nodes = [{"id": f"d{n}", "resolved": False, "notes": {"pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": []}} for n in range(first, first + count)]
    return {"pageInfo": {"hasNextPage": has_next, "endCursor": cursor}, "nodes": nodes}


def cache_request(out, query, variables, answer):
    """Write the answer of gitlab.com to one GraphQL request into the cache."""
    body = json.dumps({"query": query, "variables": variables}, sort_keys=True)
    key = hashlib.sha256((GRAPHQL + body).encode()).hexdigest()
    target = Path(out) / "raw" / "http" / key[:2] / f"{key}.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps({"anonymous": True, "url": GRAPHQL, "status": 200, "body": answer}))


def cache_answer(out, after, page):
    """Write the answer of gitlab.com to one MORE_MR_DISCUSSIONS request into the cache."""
    variables = {"after": after, "iid": "4962", "path": PATH}
    cache_request(out, MORE_MR_DISCUSSIONS, variables, {"data": {"project": {"mergeRequest": {"discussions": page}}}})


def pull(out):
    """Pull the merge request through the listing: the cached listing page
    holds its first page of discussions. An error of the list is raised again."""
    variables = {"after": None, "created": None, "labels": None, "notAuthor": None, "path": PATH, "since": "2026-09-15T00:00:00Z", "until": "2026-12-01T13:00:00Z"}
    node = {"iid": "4962", "discussions": discussions(0, 20, True, "MjQ")}
    page = {"pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": [node]}
    cache_request(out, MERGE_REQUESTS, variables, {"data": {"project": {"mergeRequests": page}}})
    puller = Puller(out, budget=0)
    puller.run_list(("merge_requests", PATH, None), variables["since"], variables["until"], {"created_after": None, "exclude_author": None})
    if puller.errors:
        raise RuntimeError(puller.errors[0][1])
    return json.loads((Path(out) / "raw/items/merge_requests/gitlab-org__charts__gitlab/4962.json").read_text())


class PagingTest(unittest.TestCase):
    def test_the_three_answers_of_the_loop_end_the_discussions(self):
        # The three answers of gitlab.com that made the pull loop without end
        # (lead note of 4 Dec 2026): the second page is empty, says that a next
        # page exists, and has no cursor; the first page asked again with no
        # cursor gives the first page again.
        with tempfile.TemporaryDirectory() as out:
            cache_answer(out, "MjQ", discussions(0, 0, True, None))
            cache_answer(out, None, discussions(0, 20, True, "MjQ"))
            self.assertEqual(len(pull(out)["discussions"]["nodes"]), 20)

    def test_a_page_with_items_and_no_cursor_is_an_error(self):
        # Without the empty page, the next request would ask for the first page again.
        with tempfile.TemporaryDirectory() as out:
            cache_answer(out, "MjQ", discussions(20, 5, True, None))
            cache_answer(out, None, discussions(0, 20, True, "MjQ"))
            with self.assertRaisesRegex(RuntimeError, "paging stopped"):
                pull(out)

    def test_a_cursor_that_repeats_is_an_error(self):
        with tempfile.TemporaryDirectory() as out:
            cache_answer(out, "MjQ", discussions(20, 5, True, "MjQ"))
            with self.assertRaisesRegex(RuntimeError, "paging stopped"):
                pull(out)

    def test_the_page_limit_of_an_item_counts_cached_reads(self):
        # A chain of new cursors longer than the limit, each page in the cache:
        # the limit stops it after MAX_ITEM_PAGES pages read (the first page
        # of the listing and the cached pages after it).
        with tempfile.TemporaryDirectory() as out:
            cursors = ["MjQ"] + [f"c{n}" for n in range(mine_gitlab.MAX_ITEM_PAGES + 1)]
            for n, cursor in enumerate(cursors[:-1]):
                cache_answer(out, cursor, discussions(20 + n, 1, True, cursors[n + 1]))
            with self.assertRaisesRegex(RuntimeError, f"paging stopped: list discussions, cursor c{mine_gitlab.MAX_ITEM_PAGES - 2}, {mine_gitlab.MAX_ITEM_PAGES} pages read"):
                pull(out)


    def test_the_page_limit_counts_last_pages_too(self):
        # Each discussion brings its one notes page: with the discussions page,
        # the item reads one page more than the limit.
        with tempfile.TemporaryDirectory() as out:
            node = {"iid": "4962", "discussions": discussions(0, mine_gitlab.MAX_ITEM_PAGES, False, None)}
            with self.assertRaisesRegex(RuntimeError, f"paging stopped: list .*, {mine_gitlab.MAX_ITEM_PAGES + 1} pages read"):
                Puller(out, budget=0).merge_request(PATH, node)


class FakeResponse:
    """The answer of gitlab.com to one request, for a stand-in of urllib.request.urlopen."""

    def __init__(self, body):
        self.body, self.status, self.headers = json.dumps(body).encode(), 200, {}

    def read(self):
        return self.body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class ConfidentialTest(unittest.TestCase):
    def test_the_confidential_step_gives_each_item_its_fresh_flag(self):
        with tempfile.TemporaryDirectory() as out:
            folder = Path(out) / "raw/items/work_items/gitlab-org__charts__gitlab"
            folder.mkdir(parents=True)
            for iid, confidential in (("1", False), ("2", False), ("3", True), ("4", False)):
                # Item 4 has no mark: an older client saved it.
                item = {"iid": iid, "confidential": confidential, "namespace": {"fullPath": PATH}, "anonymous": iid != "4"}
                (folder / f"{iid}.json").write_text(json.dumps(item))
            asked = []

            def gitlab(request, timeout):
                asked.append((json.loads(request.data)["variables"], request.has_header("Authorization")))
                # Item 2 became confidential: the anonymous reader no longer gets it. Item 3 is public again.
                nodes = [{"iid": iid, "confidential": False} for iid in ("1", "3", "4")]
                return FakeResponse({"data": {"project": {"workItems": {"nodes": nodes}}}})

            with mock.patch("urllib.request.urlopen", gitlab):  # the network, not our code
                counts = mine_gitlab.recheck_confidential(Puller(out, budget=5))
            self.assertEqual(asked, [({"iids": ["1", "2", "3", "4"], "path": PATH}, False)])
            self.assertEqual(counts, {"checked": 4, "confidential now (left out)": 2, "public again": 1})
            flags = {iid: json.loads((folder / f"{iid}.json").read_text())["confidential"] for iid in ("1", "2", "3", "4")}
            self.assertEqual(flags, {"1": False, "2": True, "3": False, "4": True})

    def test_the_freeze_and_the_miner_refuse_items_newer_than_the_confidential_step(self):
        with tempfile.TemporaryDirectory() as out:
            folder = Path(out) / "raw/items/work_items/gitlab-org__charts__gitlab"
            folder.mkdir(parents=True)
            (Path(out) / "visibility.json").write_text("{}")
            (Path(out) / "confidential.json").write_text("{}")
            os.utime(Path(out) / "confidential.json", (1, 1))
            (folder / "1.json").write_text(json.dumps({"iid": "1", "confidential": False, "namespace": {"fullPath": PATH}}))
            with self.assertRaisesRegex(SystemExit, "run the confidential step"):
                mine_gitlab.freeze(out, "2026-10-15T00:00:00Z", {})
            twin = types.SimpleNamespace(base=Path(out))  # the miner reads only `base` before the check
            with self.assertRaisesRegex(SystemExit, "run the confidential step"):
                list(mine_gitlab_tasks.post_t_items(twin))


SCOPE = {
    "T": "2026-10-15T00:00:00Z",
    "created_after": "2025-10-15T00:00:00Z",
    "exclude_author": "gitlab-dependency-update-bot",
    "projects": [{"path": PATH}, {"path": "gitlab-org/gitlab-shell", "closure_only": True}],
    "epic_group": "gitlab-org",
    "epic_labels": ["group::gitaly"],
}


class AnonymousClientTest(unittest.TestCase):
    def test_a_cached_record_without_the_anonymous_mark_is_read_again(self):
        with tempfile.TemporaryDirectory() as out:
            cache_answer(out, "MjQ", discussions(0, 0, False, None))
            record = next((Path(out) / "raw" / "http").glob("*/*.json"))
            record.write_text(json.dumps({key: value for key, value in json.loads(record.read_text()).items() if key != "anonymous"}))
            with self.assertRaises(TryLater):  # a new read needs gitlab.com; the budget is 0
                Puller(out, budget=0).query(MORE_MR_DISCUSSIONS, after="MjQ", iid="4962", path=PATH)

    def test_the_pull_stops_when_a_token_is_set(self):
        with tempfile.TemporaryDirectory() as out, mock.patch.dict(os.environ, {"GITLAB_TOKEN": "a-token"}):
            with self.assertRaisesRegex(SystemExit, "anonymous only"):
                Puller(out, budget=5)


class ScopeTest(unittest.TestCase):
    def test_a_list_asks_for_the_items_created_after_the_start_and_not_of_the_left_out_author(self):
        # The cache holds only the answer to the request with both filters: a
        # request without one of them would need gitlab.com, and the budget is 0.
        with tempfile.TemporaryDirectory() as out:
            variables = {
                "after": None,
                "created": "2025-10-15T00:00:00Z",
                "labels": None,
                "notAuthor": "gitlab-dependency-update-bot",
                "path": PATH,
                "since": "2026-09-15T00:00:00Z",
                "until": "2026-12-01T13:00:00Z",
            }
            node = {"iid": "7", "discussions": discussions(0, 1, False, None)}
            page = {"pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": [node]}
            cache_request(out, MERGE_REQUESTS, variables, {"data": {"project": {"mergeRequests": page}}})
            puller = Puller(out, budget=0)
            count = puller.run_list(("merge_requests", PATH, None), variables["since"], variables["until"], SCOPE)
            self.assertEqual((count, puller.errors), (1, []))
            self.assertTrue((Path(out) / "raw/items/merge_requests/gitlab-org__charts__gitlab/7.json").exists())

    def test_an_epics_list_of_the_group_saves_each_epic(self):
        # The anonymous answer of gitlab.com to an epics page has this shape
        # (asked on 5 Dec 2026 for group::gitaly).
        with tempfile.TemporaryDirectory() as out:
            variables = {
                "after": None,
                "created": "2025-10-15T00:00:00Z",
                "labels": ["group::gitaly"],
                "path": "gitlab-org",
                "since": "2026-09-15T00:00:00Z",
                "until": "2026-12-01T13:00:00Z",
            }
            epic = {
                "iid": "21",
                "updatedAt": "2026-11-02T00:00:00Z",
                "confidential": False,
                "namespace": {"fullPath": "gitlab-org"},
                "workItemType": {"name": "Epic"},
                "widgets": [{"type": "NOTES", "discussions": discussions(0, 1, False, None)}],
            }
            page = {"pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": [epic]}
            cache_request(out, GROUP_EPICS, variables, {"data": {"group": {"workItems": page}}})
            puller = Puller(out, budget=0)
            count = puller.run_list(("epics", "gitlab-org", ["group::gitaly"]), variables["since"], variables["until"], SCOPE)
            self.assertEqual((count, puller.errors), (1, []))
            self.assertTrue((Path(out) / "raw/items/epics/gitlab-org/21.json").exists())

    def test_a_reference_does_not_bring_back_a_merge_request_of_the_left_out_author(self):
        with tempfile.TemporaryDirectory() as out:
            def mr(iid, author, description=""):
                url = f"https://gitlab.com/{PATH}/-/merge_requests/{iid}"
                return {"iid": iid, "webUrl": url, "updatedAt": "2026-11-02T00:00:00Z", "author": {"username": author}, "description": description, "discussions": discussions(0, 0, False, None)}

            pulled = Path(out) / "raw/items/merge_requests/gitlab-org__charts__gitlab/1.json"
            pulled.parent.mkdir(parents=True)
            pulled.write_text(json.dumps(mr("1", "someone", "Needs !5 and !6.")))
            page = {"pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": [mr("5", "gitlab-dependency-update-bot"), mr("6", "someone")]}
            cache_request(out, MERGE_REQUESTS_BY_IID, {"iids": ["5", "6"], "path": PATH}, {"data": {"project": {"mergeRequests": page}}})
            puller = Puller(out, budget=0)
            jobs, run = pull_closure(puller, SCOPE)
            for job in jobs:
                run(job)
            self.assertEqual(puller.errors, [])
            self.assertEqual(sorted(p.name for p in pulled.parent.iterdir()), ["1.json", "6.json"])

    def test_a_second_run_of_the_closure_does_not_grow_its_target(self):
        # The growth of 6 Dec (2,590, then 2,623, then 3,146 targets): a run
        # read the items of the closure of the run before as sources. Here the
        # first run pulls !5, which changed after T and links !9; the second
        # run must not want !9. Cached answers only, no network.
        with tempfile.TemporaryDirectory() as out:
            folder = Path(out) / "raw/items/merge_requests/gitlab-org__charts__gitlab"
            folder.mkdir(parents=True)

            def mr(iid, updated, description):
                url = f"https://gitlab.com/{PATH}/-/merge_requests/{iid}"
                return {"iid": iid, "webUrl": url, "updatedAt": updated, "author": {"username": "someone"}, "description": description, "discussions": discussions(0, 0, False, None)}

            (folder / "1.json").write_text(json.dumps(mr("1", "2026-11-02T00:00:00Z", "Needs !5.")))  # a list item after T
            (folder / "2.json").write_text(json.dumps(mr("2", "2026-09-20T00:00:00Z", "See !7.")))  # a list item before T: not a source
            page = {"pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": [mr("5", "2026-11-05T00:00:00Z", "Then !9.")]}
            cache_request(out, MERGE_REQUESTS_BY_IID, {"iids": ["5"], "path": PATH}, {"data": {"project": {"mergeRequests": page}}})
            self.assertEqual(dict(mine_gitlab.missing_references(out, SCOPE)), {("mr", PATH): {5}})
            puller = Puller(out, budget=0)
            jobs, run = pull_closure(puller, SCOPE)
            for job in jobs:
                run(job)
            self.assertEqual(puller.errors, [])
            self.assertEqual(dict(mine_gitlab.missing_references(out, SCOPE)), {})

    def test_a_linked_item_that_the_anonymous_reader_does_not_get_is_unavailable(self):
        # The stop of 7 Dec: GitLab answered {"group": null} for the epics of a
        # group that an anonymous reader does not see. A batch can also lack
        # one item (deleted, moved, or hidden). Both are unavailable: recorded,
        # never asked again, never saved (so never gold), and the closure goes on.
        with tempfile.TemporaryDirectory() as out:
            folder = Path(out) / "raw/items/merge_requests/gitlab-org__charts__gitlab"
            folder.mkdir(parents=True)

            def mr(iid, description=""):
                url = f"https://gitlab.com/{PATH}/-/merge_requests/{iid}"
                return {"iid": iid, "webUrl": url, "updatedAt": "2026-11-02T00:00:00Z", "author": {"username": "someone"}, "description": description, "discussions": discussions(0, 0, False, None)}

            (folder / "1.json").write_text(json.dumps(mr("1", "Needs !5 and !6, see gitlab-org/hidden&46 and #7.")))
            page = {"pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": [mr("6")]}
            cache_request(out, MERGE_REQUESTS_BY_IID, {"iids": ["5", "6"], "path": PATH}, {"data": {"project": {"mergeRequests": page}}})
            cache_request(out, mine_gitlab.GROUP_WORK_ITEMS_BY_IID, {"iids": ["46"], "path": "gitlab-org/hidden"}, {"data": {"group": None}})
            cache_request(out, mine_gitlab.PROJECT_WORK_ITEMS_BY_IID, {"iids": ["7"], "path": PATH}, {"data": {"project": {"workItems": {"pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": []}}}})
            puller = Puller(out, budget=0)
            jobs, run = pull_closure(puller, SCOPE)
            self.assertEqual(len(jobs), 3)
            for job in jobs:
                run(job)
            self.assertEqual(puller.errors, [])
            self.assertEqual(sorted(p.relative_to(Path(out) / "raw/items").as_posix() for p in (Path(out) / "raw/items").glob("*/*/*.json")), ["merge_requests/gitlab-org__charts__gitlab/1.json", "merge_requests/gitlab-org__charts__gitlab/6.json"])
            # The second run asks for none of them (a request would stop it: the budget is 0).
            self.assertEqual(dict(mine_gitlab.missing_references(out, SCOPE)), {})
            jobs, run = pull_closure(Puller(out, budget=0), SCOPE)
            self.assertEqual(jobs, [])
            self.assertEqual(mine_gitlab.unavailable(out), {("mr", PATH, 5), ("epic", "gitlab-org/hidden", 46), ("issue", PATH, 7)})

    def test_a_light_closure_item_keeps_its_first_page_and_an_item_changed_after_t_reads_all(self):
        with tempfile.TemporaryDirectory() as out:
            def mr(iid, updated):
                url = f"https://gitlab.com/{PATH}/-/merge_requests/{iid}"
                return {"iid": iid, "webUrl": url, "updatedAt": updated, "author": {"username": "someone"}, "description": "", "discussions": discussions(0, 30, True, "MzA")}

            pulled = Path(out) / "raw/items/merge_requests/gitlab-org__charts__gitlab/1.json"
            pulled.parent.mkdir(parents=True)
            pulled.write_text(json.dumps({**mr("1", "2026-11-02T00:00:00Z"), "discussions": discussions(0, 0, False, None), "description": "!5 and !6"}))
            page = {"pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": [mr("5", "2026-01-02T00:00:00Z"), mr("6", "2026-11-03T00:00:00Z")]}
            cache_request(out, MERGE_REQUESTS_BY_IID, {"iids": ["5", "6"], "path": PATH}, {"data": {"project": {"mergeRequests": page}}})
            # Only item 6 changed after T: only its next page is in the cache, and the budget is 0.
            cache_request(out, MORE_MR_DISCUSSIONS, {"after": "MzA", "iid": "6", "path": PATH}, {"data": {"project": {"mergeRequest": {"discussions": discussions(30, 2, False, None)}}}})
            puller = Puller(out, budget=0)
            jobs, run = pull_closure(puller, SCOPE)
            for job in jobs:
                run(job)
            self.assertEqual(puller.errors, [])
            light = json.loads((pulled.parent / "5.json").read_text())
            full = json.loads((pulled.parent / "6.json").read_text())
            self.assertEqual((len(light["discussions"]["nodes"]), light["partial_discussions"], light["closure"]), (30, True, True))
            self.assertEqual((len(full["discussions"]["nodes"]), "partial_discussions" in full, full["closure"]), (32, False, True))

    def test_the_labels_of_a_project_of_the_epic_group_come_from_the_group_list(self):
        # 8 Dec: the project list of labels also gives each label of the
        # ancestor groups (includeAncestorGroups: false or not), so each of the
        # ten projects paged through the 13,000 labels of gitlab-org again. The
        # group list (includeDescendantGroups) has the labels of its projects.
        with tempfile.TemporaryDirectory() as out:
            def page(root, *nodes):
                return {"data": {root: {"labels": {"pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": [{"id": f"gid://gitlab/Label/{i}", "title": t} for i, t in nodes]}}}}

            scope = {**SCOPE, "projects": [{"path": PATH}, {"path": "outside/project"}]}
            cache_request(out, mine_gitlab.GROUP_LABELS, {"after": None, "path": "gitlab-org"}, page("group", (1, "group::gitaly"), (2, "charts only")))
            cache_request(out, mine_gitlab.PROJECT_LABELS, {"after": None, "path": "outside/project"}, page("project", (3, "outside")))
            # The budget is 0 and no answer for the list of PATH is in the cache: a request for it stops the step.
            self.assertEqual(mine_gitlab.pull_labels(Puller(out, budget=0), scope), {"1": "group::gitaly", "2": "charts only", "3": "outside"})

    def test_a_closure_only_project_has_no_list(self):
        self.assertEqual(
            jobs_of(SCOPE),
            [("work_items", PATH, None), ("merge_requests", PATH, None), ("epics", "gitlab-org", ["group::gitaly"])],
        )


class FreezeTest(unittest.TestCase):
    def test_a_partial_item_keeps_its_live_state_and_not_a_state_from_its_first_page(self):
        # Closed in March (a note on the first page), reopened later (a note on
        # a page that the pull did not read), unchanged since June: open at T.
        close = {"id": "n1", "body": "closed", "system": True, "internal": False, "createdAt": "2026-03-01T00:00:00Z", "updatedAt": "2026-03-01T00:00:00Z", "author": {"username": "someone"}, "systemNoteMetadata": {"action": "closed"}}
        page = discussions(0, 1, True, "MzA")
        page["nodes"][0]["notes"]["nodes"] = [close]
        item = {
            "iid": "5",
            "title": "Move the registry",
            "description": "The plan.",
            "state": "opened",
            "createdAt": "2026-02-01T00:00:00Z",
            "updatedAt": "2026-06-01T00:00:00Z",
            "mergedAt": None,
            "closedAt": None,
            "discussions": page,
            "partial_discussions": True,
            "assignees": {"nodes": []},
            "reviewers": {"nodes": []},
            "labels": {"nodes": []},
        }
        counts = collections.Counter()
        frozen = mine_gitlab.freeze_item(item, "merge_requests", PATH, "2026-10-15T00:00:00Z", {}, counts)
        self.assertEqual((frozen["state"], frozen["title"], frozen["description"]), ("opened", "Move the registry", "The plan."))
        self.assertEqual(frozen["twin"]["flags"], ["partial_discussions"])
        self.assertEqual(counts["partial_discussions"], 1)

    def test_the_freeze_report_counts_the_unavailable_items_of_each_project(self):
        with tempfile.TemporaryDirectory() as out:
            Path(out, "raw").mkdir()
            Path(out, "visibility.json").write_text("{}")
            # The largest merge request of the project is !6, so !15032045514 (a job
            # number in the text of a Markdown link) is not a real item; !5 can be one.
            saved = Path(out) / "raw/items/merge_requests/gitlab-org__charts__gitlab/6.json"
            saved.parent.mkdir(parents=True)
            saved.write_text(json.dumps({"iid": "6", "webUrl": f"https://gitlab.com/{PATH}/-/merge_requests/6"}))
            Puller(out, budget=0).add_unavailable({("issue", PATH, 7), ("mr", PATH, 5), ("mr", PATH, 15032045514), ("epic", "gitlab-org/hidden", 46)})
            Path(out, "confidential.json").write_text("{}")
            report = mine_gitlab.freeze(out, "2026-10-15T00:00:00Z", {})
            self.assertEqual(
                {k: v for k, v in report.items() if k.startswith("unavailable")},
                {
                    f"unavailable linked items: {PATH}": 3,
                    "unavailable linked items: gitlab-org/hidden": 1,
                    "unavailable linked items, not real (iid above the largest pulled iid of its kind and project)": 1,
                    "unavailable linked items, maybe real (hidden, gone, moved, or a wrong kind or project)": 3,
                },
            )


class MinerTest(unittest.TestCase):
    def mine(self, partial):
        """Mine one post-T issue that links a merge request of two projects;
        the charts merge request has partial discussions or not."""
        with tempfile.TemporaryDirectory() as out:
            base = Path(out)
            gitaly = "gitlab-org/gitaly"
            public = {"visibility": "public", "work_items": "ENABLED", "merge_requests": "ENABLED"}
            (base / "visibility.json").write_text(json.dumps({PATH: public, gitaly: public}))
            anchor = {
                "iid": "100",
                "title": "Pick the registry layout",
                "createdAt": "2026-11-01T00:00:00Z",
                "updatedAt": "2026-11-02T00:00:00Z",
                "webUrl": f"https://gitlab.com/{PATH}/-/issues/100",
                "author": {"username": "someone"},
                "namespace": {"fullPath": PATH},
                "workItemType": {"name": "Issue"},
                "widgets": [{"type": "DESCRIPTION", "description": "We decided it in !5 and gitlab-org/gitaly!3."}, {"type": "NOTES", "discussions": discussions(0, 0, False, None)}],
            }
            linked = {"iid": "5", "webUrl": f"https://gitlab.com/{PATH}/-/merge_requests/5", "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-02T00:00:00Z", "partial_discussions": partial}
            for kind, home, item in (("work_items", PATH, anchor), ("merge_requests", PATH, linked)):
                folder = base / "raw/items" / kind / home.replace("/", "__")
                folder.mkdir(parents=True, exist_ok=True)
                (folder / f"{item['iid']}.json").write_text(json.dumps(item))
            (base / "confidential.json").write_text("{}")
            store = base / "store"
            sites = {"jira": "https://jira.example", "confluence": "https://wiki.example"}
            (store / "github").mkdir(parents=True)
            (store / "manifest.json").write_text(json.dumps({"gitlab": {"epicGroups": {}, "projects": {}}, "jira": {"projects": []}, "sites": sites}))
            for repo, number in (("charts-gitlab", 5), ("gitaly", 3)):
                url = f"https://github.com/gitlab-org/{repo}/pull/{number}"
                record = {"issue": {"title": f"Change {number}", "body": "", "html_url": url}, "comments": [], "review_comments": [], "files": []}
                (store / "github/gitlab-org" / repo).mkdir(parents=True, exist_ok=True)
                (store / "github/gitlab-org" / repo / f"{number}.json").write_text(json.dumps(record))
            refs = {"github:gitlab-org/charts-gitlab#5": "github/charts-gitlab/5.md", "github:gitlab-org/gitaly#3": "github/gitaly/3.md"}
            (base / "refs.json").write_text(json.dumps(refs))
            projects = [{"path": PATH, "github": "gitlab-org/charts-gitlab", "jira": "CHARTS"}, {"path": gitaly, "github": "gitlab-org/gitaly", "jira": "GITALY"}]
            (base / "scope.json").write_text(json.dumps({"T": "2026-10-15T00:00:00Z", "until": "2026-12-01T13:00:00Z", "projects": projects}))
            argv = ["mine_gitlab_tasks.py", "--scope", str(base / "scope.json"), "--dir", out, "--out", str(base / "candidates.json"), "--refs", str(base / "refs.json")]
            with mock.patch("sys.argv", argv), mock.patch("sys.stdout"):
                mine_gitlab_tasks.main()
            return [c["gold"]["records"] for c in json.loads((base / "candidates.json").read_text())["candidates"]]

    def test_a_partial_record_is_never_gold(self):
        self.assertEqual(self.mine(partial=False), [["github/charts-gitlab/5.md", "github/gitaly/3.md"]])
        # Without the partial record, the trail holds one project: no T5 task.
        self.assertEqual(self.mine(partial=True), [])


if __name__ == "__main__":
    unittest.main()
