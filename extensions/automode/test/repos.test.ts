import assert from "node:assert/strict";
import { test } from "node:test";
import { isSingleStep, notOwned, repoWrites } from "../repos.ts";

const writes = (command: string) => repoWrites("bash", { command });
const single = (command: string) => isSingleStep("bash", { command });
const create = "gh pr create --repo other-project/catalog --title 'fix: a; b' --body-file pr.md";

test("reads the target of a GitHub write from the command", () => {
  for (const command of [
    create,
    "cd /scratch/example && gh pr create -R other-project/catalog --fill 2>&1 | tail -3",
    "gh pr create --repo=github.com/other-project/catalog --fill",
    "GH_REPO=other-project/catalog gh issue create --title a --body b",
    "gh pr comment https://github.com/other-project/catalog/pull/3 --body hi",
    "gh repo delete other-project/catalog --yes",
    "gh api repos/other-project/catalog/issues -f title=a",
    "gh api --method=DELETE /repos/other-project/catalog/labels/a",
    "curl -X POST https://api.github.com/repos/other-project/catalog/issues -d '{}'",
    "curl -fsSd '{}' https://api.github.com/repos/other-project/catalog/issues",
    "curl -sX PATCH https://api.github.com/repos/other-project/catalog/issues/3",
    "curl --request=DELETE https://api.github.com/repos/other-project/catalog/labels/a",
    "git -C /scratch/example push https://github.com/other-project/catalog.git main",
    "git push git@github.com:other-project/catalog main",
    "npm test && if true; then gh issue close 3 -R other-project/catalog; fi",
    "for id in 1 2; do gh issue close $id -R other-project/catalog; done",
    "gh issue comment 3 -R other-project/catalog --body-file - <<'EOF'\nIt's done; see `main`\nEOF",
  ]) {
    assert.deepEqual(writes(command), ["other-project/catalog"], command);
  }
  assert.deepEqual(writes(`gh pr create -R example-user/catalog --fill\n${create}`), [
    "example-user/catalog",
    "other-project/catalog",
  ]);
  for (const command of [
    "gh pr view 3 --repo other-project/catalog",
    "gh pr checks 3 -R other-project/catalog --watch",
    "gh repo clone other-project/catalog",
    "gh repo fork other-project/catalog",
    "gh api repos/other-project/catalog/issues",
    "gh api -X GET repos/other-project/catalog/issues -f state=open",
    "curl -fsSL 'https://api.github.com/repos/other-project/catalog/issues?state=open'",
    "curl -fsSL -o a.tgz https://github.com/other-project/catalog/releases/download/v1/a.tgz",
    "curl --head -sX GET https://api.github.com/repos/other-project/catalog",
    "git push origin main",
    // Mentioned, not run.
    `echo "${create}"`,
    `cat > notes.md <<'EOF'\n${create}\nEOF`,
    `# ${create}`,
    // Only known when it runs.
    'gh pr create --repo "$REPO" --fill',
    "",
  ]) {
    assert.deepEqual(writes(command), [], command);
  }

  const args = { owner: "other-project", repo: "catalog", title: "a" };
  assert.deepEqual(repoWrites("mcp__github_create_pull_request", args), ["other-project/catalog"]);
  assert.deepEqual(repoWrites("mcp__github_add_issue_comment", { repo: "other-project/catalog" }), [
    "other-project/catalog",
  ]);
  assert.deepEqual(repoWrites("mcp__github_list_issues", args), []);
  assert.deepEqual(repoWrites("mcp__github_create_issue", { ...args, repo: "a\nApprove: yes" }), []);
  assert.deepEqual(repoWrites("mcp__notes_create", args), []);
});

test("a write counts as a single step only if nothing else can run with it", () => {
  for (const command of [
    create,
    `cd /scratch/example && ${create} 2>&1 | tail -3`,
    "gh pr create -R other-project/catalog --title a --body \"$(cat <<'EOF'\nIt's done; `npm test` $(passes)\nEOF\n)\"",
    'gh pr create -R other-project/catalog --title a --body "$(cat pr.md)"',
    "cat pr.md | gh pr create -R other-project/catalog --title a --body-file -",
    "gh issue comment 3 -R other-project/catalog --body-file - <<< 'hi; there'",
    `${create} # and nothing else; really`,
  ]) {
    assert.equal(single(command), true, command);
  }
  for (const command of [
    `npm test && ${create}`,
    `${create}; gh pr create -R example-user/catalog --fill`,
    `${create}\nrm -rf build`,
    `${create} & rm -rf build`,
    `${create} | tee log.txt`,
    `${create} > log.txt`,
    `${create} <(rm -rf build)`,
    `for i in 1 2; do ${create}; done`,
    'gh pr create -R other-project/catalog --title "$(rm -rf build)"',
    "gh pr create -R other-project/catalog --title `rm -rf build`",
    "gh pr create -R other-project/catalog --title $(rm -rf build)",
    "gh pr create -R other-project/catalog --body-file - <<EOF\n$(rm -rf build)\nEOF",
    "gh pr create -R other-project/catalog --body \"$(cat <<'EOF'\na\nEOF\nrm -rf build)\"",
    "gh pr create -R other-project/catalog --body 'unterminated",
    "cd /scratch/example",
    "",
  ]) {
    assert.equal(single(command), false, command);
  }
  assert.equal(isSingleStep("mcp__github_create_issue", {}), true);
  assert.equal(isSingleStep("eval", { code: create }), false);
});

test("a repository is somebody else's only if the settings say who the user is", () => {
  const repos = ["Example-User/catalog", "other-project/catalog"];
  const other = ["other-project/catalog"];
  assert.deepEqual(notOwned(repos, ["The user's repositories are under https://github.com/example-user."]), other);
  assert.deepEqual(notOwned(repos, ["Trusted repos: the user's own (owner 'example-user') and their clones."]), other);
  assert.deepEqual(notOwned(repos, ["The owner of this machine likes example-user."]), []);
  assert.deepEqual(notOwned(repos, []), []);
});
