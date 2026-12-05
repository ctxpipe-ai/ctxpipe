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
from gitlab_api import GRAPHQL
from mine_gitlab import MORE_MR_DISCUSSIONS, Puller

PATH = "gitlab-org/charts/gitlab"


def discussions(first, count, has_next, cursor):
    nodes = [{"id": f"d{n}", "resolved": False, "notes": {"pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": []}} for n in range(first, first + count)]
    return {"pageInfo": {"hasNextPage": has_next, "endCursor": cursor}, "nodes": nodes}


def cache_answer(out, after, page):
    """Write the answer of gitlab.com to one MORE_MR_DISCUSSIONS request into the cache."""
    body = json.dumps({"query": MORE_MR_DISCUSSIONS, "variables": {"after": after, "iid": "4962", "path": PATH}}, sort_keys=True)
    key = hashlib.sha256((GRAPHQL + body).encode()).hexdigest()
    target = Path(out) / "raw" / "http" / key[:2] / f"{key}.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    answer = {"data": {"project": {"mergeRequest": {"discussions": page}}}}
    target.write_text(json.dumps({"url": GRAPHQL, "status": 200, "body": answer}))


def pull(out):
    """Pull the merge request from its first page of discussions (the listing page)."""
    node = {"iid": "4962", "discussions": discussions(0, 20, True, "MjQ")}
    Puller(out, budget=0).merge_request(PATH, node)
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
        # A chain of new cursors one page longer than the limit, each page in
        # the cache: the limit stops it.
        with tempfile.TemporaryDirectory() as out:
            cursors = ["MjQ"] + [f"c{n}" for n in range(mine_gitlab.MAX_ITEM_PAGES + 1)]
            for n, cursor in enumerate(cursors[:-1]):
                cache_answer(out, cursor, discussions(20 + n, 1, True, cursors[n + 1]))
            with self.assertRaisesRegex(RuntimeError, "paging stopped: list discussions, cursor c299"):
                pull(out)


if __name__ == "__main__":
    unittest.main()
