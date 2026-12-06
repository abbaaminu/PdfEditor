# Releasing (`.github/workflows/build.yml`)

Pushing a tag that starts with `v` (e.g. `v1.0.0`) builds the Electron apps + Android
artifacts, then publishes the installers to **`abbaaminu/pdf-editor-release`** — a
*different* repository from this one. The workflow can also be run manually
(`workflow_dispatch`) to build without publishing.

## Required secret: `RELEASE_REPO_TOKEN`

Add it to **this** repository (`abbaaminu/pdfeditor`) under
*Settings → Secrets and variables → Actions → New repository secret*.

> The built-in `GITHUB_TOKEN` is scoped to the repository that runs the workflow and
> can never create a release in `pdf-editor-release`, no matter what `permissions:`
> block is set. A PAT is mandatory for this cross-repo publish.

### Token requirements

| Token type | What it needs |
| --- | --- |
| Classic PAT | `repo` scope (that is enough; no `workflow`/`admin` needed). |
| Fine-grained PAT | Repository access → *Only select repositories* → `abbaaminu/pdf-editor-release`. Repository permissions → **Contents: Read and write**. (Adding `abbaaminu/pdfeditor` is optional.) |

Extra things that silently break the token:

- Fine-grained PATs expire by default (30 days) — renew before a release.
- If the owner is an organisation with SAML SSO, click **Configure SSO → Authorize**.
- The secret must be a **repository** secret. An *environment* secret is invisible to
  the `publish` job because it declares no `environment:`.

## Why the token is passed with `with: token:` and not `env: GITHUB_TOKEN:`

`softprops/action-gh-release@v2` declares its `token` input with a default of
`${{ github.token }}`, and the action now prefers that input over the `GITHUB_TOKEN`
environment variable:

```ts
const parseToken = (env: Env): string => {
  const inputToken = env.INPUT_TOKEN?.trim();
  if (inputToken) return inputToken;   // always non-empty because of the default
  return env.GITHUB_TOKEN?.trim() || '';
};
```

So `env: GITHUB_TOKEN: ${{ secrets.RELEASE_REPO_TOKEN }}` is ignored and the step runs
as the workflow's own read-only integration token. The API then answers:

```
403 {"message":"Resource not accessible by integration"}
⚠️ GitHub release failed with status: 403
Skip retry — your GitHub token/PAT does not have the required permission to create a release
```

The fix is the explicit input, which is what the workflow uses now:

```yaml
- uses: softprops/action-gh-release@v2
  with:
    token: ${{ secrets.RELEASE_REPO_TOKEN }}
    repository: abbaaminu/pdf-editor-release
```

## Troubleshooting

The `Validate Release Token` step runs before anything is downloaded and checks the
secret against the GitHub API, so most mistakes fail fast with a named error.

| Symptom | Meaning | Fix |
| --- | --- | --- |
| `RELEASE_REPO_TOKEN is not set` | Secret missing, empty, or defined in another repo/environment. | Create it in `abbaaminu/pdfeditor` → Actions → Secrets. |
| `Release token rejected (401)` | Token invalid, revoked, or expired. | Create a new PAT and update the secret. |
| `Release token cannot see … (HTTP 404)` | Token has no access to the release repo (or the repo name is wrong). | Add the repo to the PAT's repository list; re-check the name. |
| `Release token is read-only on …` | Token can only read the release repo. | Give it `repo` scope / `Contents: Read and write`. |
| `403 Resource not accessible by integration` | The step ran with the default `GITHUB_TOKEN`. | Make sure the token is passed via `with: token:` (see above), not `env:`. |
| `403 Resource not accessible by personal access token` | The PAT reached the API but lacks the permission for that action. | Check scopes/repository selection on the PAT. |
