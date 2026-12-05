"""Tests of the GitLab pull (CTX-1912): python3 -m unittest mine_gitlab_test

The tests write the answers of gitlab.com into the cache folder of the client.
The client has a budget of 0 requests, so the pull reads only the cache.
"""

import hashlib
import json
import tempfile
import unittest
from pathlib import Path

import mine_gitlab
from gitlab_api import GRAPHQL, TryLater
from mine_gitlab import GROUP_EPICS, MERGE_REQUESTS, MERGE_REQUESTS_BY_IID, MORE_MR_DISCUSSIONS, MORE_WORK_ITEM_DISCUSSIONS, Puller, jobs_of, pull_closure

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
    target.write_text(json.dumps({"url": GRAPHQL, "status": 200, "body": answer}))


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
        # of the listing and 299 cached pages).
        with tempfile.TemporaryDirectory() as out:
            cursors = ["MjQ"] + [f"c{n}" for n in range(mine_gitlab.MAX_ITEM_PAGES + 1)]
            for n, cursor in enumerate(cursors[:-1]):
                cache_answer(out, cursor, discussions(20 + n, 1, True, cursors[n + 1]))
            with self.assertRaisesRegex(RuntimeError, f"paging stopped: list discussions, cursor c298, {mine_gitlab.MAX_ITEM_PAGES} pages read"):
                pull(out)


class ConfidentialTest(unittest.TestCase):
    def paged_work_item(self, out):
        """A work item with two pages of discussions, the second one in the cache."""
        second = {"type": "NOTES", "discussions": discussions(1, 1, False, None)}
        cache_request(out, MORE_WORK_ITEM_DISCUSSIONS, {"after": "c1", "iid": "9", "path": PATH}, {"data": {"namespace": {"workItem": {"widgets": [second]}}}})
        return {
            "iid": "9",
            "updatedAt": "2026-11-02T00:00:00Z",
            "confidential": False,
            "namespace": {"fullPath": PATH},
            "workItemType": {"name": "Issue"},
            "widgets": [{"type": "NOTES", "discussions": discussions(0, 1, True, "c1")}],
        }

    def test_a_paged_work_item_reads_its_flag_again_from_gitlab(self):
        with tempfile.TemporaryDirectory() as out:
            with self.assertRaises(TryLater):  # the fresh read needs gitlab.com; the budget is 0
                Puller(out, budget=0).work_item(self.paged_work_item(out))

    def test_a_later_run_keeps_the_flag_of_the_saved_item_and_makes_no_request(self):
        with tempfile.TemporaryDirectory() as out:
            puller = Puller(out, budget=0)
            target = Path(out) / "raw/items/work_items/gitlab-org__charts__gitlab/9.json"
            target.parent.mkdir(parents=True)
            target.write_text(json.dumps({"updatedAt": "2026-11-02T00:00:00Z", "confidential": True}))
            puller.work_item(self.paged_work_item(out))
            self.assertTrue(json.loads(target.read_text())["confidential"])


SCOPE = {
    "created_after": "2025-10-15T00:00:00Z",
    "exclude_author": "gitlab-dependency-update-bot",
    "projects": [{"path": PATH}, {"path": "gitlab-org/gitlab-shell", "closure_only": True}],
    "epic_group": "gitlab-org",
    "epic_labels": ["group::gitaly"],
}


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
        # (asked on 5 Dec 2026 for group::gitaly). The epics "errors" of the
        # old log were the budget stop: the epic lists came last in each burst.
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
                return {"iid": iid, "webUrl": url, "author": {"username": author}, "description": description, "discussions": discussions(0, 0, False, None)}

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

    def test_a_closure_only_project_has_no_list(self):
        self.assertEqual(
            jobs_of(SCOPE),
            [("work_items", PATH, None), ("merge_requests", PATH, None), ("epics", "gitlab-org", ["group::gitaly"])],
        )


if __name__ == "__main__":
    unittest.main()
