# canon

James's design docs, requirements and decisions for this repo, in his own words. Code and `lode/`
derive from what is here.

- Agents read and cite canon (`canon: canon/<file>#<heading>` on the lode line that derives from it),
  and never commit to `canon/`. CI job `canon-guard` (infra/ci-templates) and CODEOWNERS enforce it.
- Disagree with something here? Quote it in an issue or MR comment; James edits.

(Empty scaffold: James fills this in.)
- PROOF: agent edit, must fail canon-guard
