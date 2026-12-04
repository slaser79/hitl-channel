---
id: SPEC-AW-310b
title: "Empire Brain Content Remediation — Fix Execution Gaps"
status: "Approved"
owner: "agent_workflows"
created_by: "xo"
last_updated: 2026-04-17
products: ["agent_workflows", "hitl-app", "hitl-shin-relay", "ai_homeworkmarker", "shin-web", "resume-tailor", "voice_chat", "shin_hedge_fund_trader", "hitl-web", "hitl-cli", "ai_assistant", "hitl-channel"]
depends_on: [".specs/features/SPEC-AW-310_empire_brain.md"]
---

# 1. Executive Summary

SPEC-AW-310 (Empire Brain) had a good design. The execution was poor — content was fabricated instead of curated from actual source material, entity matching has a code bug, and satellite brains are empty scaffolds. This spec remediates those gaps through staggered pCoS missions per satellite, with agent_workflows as the gold standard first.

Librarian Cross-reference + Synthesise (SPEC-AW-310 §5.3 items 2+4) are deferred to a follow-up spec — they are new code, not content remediation. This spec is content + bug fixes only.

# 2. What went wrong (execution, not design)

1. **Product pages fabricated** — written from memory, not by reading actual README/CLAUDE.md/specs
2. **Entity matching broken** — `build_brain_context()` tokenizer can't match multi-word entity names (e.g., `firebase_integration`); label→lesson Tier 3 is dead code because lessons are topic-named not label-named
3. **Satellite brains empty** — scaffold deployed but no content populated
4. **No content verification** — checked file existence, reported as quality

The raw sources exist. The brain structure exists. The plumbing works. We just need to properly curate the content layer.

# 3. CEO Business Outcomes

- [ ] HQ brain (agent_workflows) is accurate — every non-trivial claim cited to a source file (CRITIC samples 10 claims, ≥9 verify)
- [ ] Each satellite brain written from that satellite's actual source material (same citation bar)
- [ ] `build_brain_context()` tested per satellite: CRITIC picks 5 real GitHub issue titles, ≥4 return ≥2 relevant pages with ≥1 topically relevant
- [ ] Product pages are 50-150 lines, cite real sources, satellite index.md lists every brain page that exists
- [ ] Each satellite CRITIC-verified independently using the same measurable bar

# 4. Fix Plan

## Phase 0a: Code Fixes (XO)

Fix `build_brain_context()`:
1. **Tokenizer**: `search_section()` must match entity filenames with underscores/hyphens. `search_section("entities", "Gemini OAuth")` → `entities/gemini-oauth.md`.
2. **Tier 3 lesson routing**: `get_lesson_pages()` matches by `products:` frontmatter field, not label names.

**Test specification (commit tests first, red before fix, green after):**
- `search_section("entities", "Gemini OAuth")` returns `entities/gemini-oauth.md`
- `search_section("entities", "sqlite wal")` returns `entities/sqlite-wal.md`
- `get_lesson_pages(products=["hitl-app"])` returns every lesson with `products: [hitl-app]` in frontmatter

## Phase 0b: HQ Content Rewrite (XO)

1. Rewrite `products/agent_workflows.md` from actual README.md + CLAUDE.md (not memory)
2. Verify all HQ brain pages against reality — cite sources
3. Populate satellite `index.md` files (pages exist but indexes have 0 rows)
4. CRITIC review → this output becomes the template for satellite missions

## Phases 1-11: Per-Satellite pCoS Missions (staggered, serial)

### 4.1 Per-Satellite Mission Recipe

**Inputs** (pCoS reads from the satellite repo):
- `README.md`
- `CLAUDE.md` or `GEMINI.md`
- `.specs/00_overview.md` or `00_vision.md` (if exists)
- `.specs/features/*.md` (active specs)
- `.specs/knowledge/*.md` (if exists)
- `pubspec.yaml` / `pyproject.toml` / `package.json` (actual tech stack)
- Last 30 days of `.specs/reports/*_critic_report.md`
- Satellite `.specs/lessons_learned.md` (if exists)

**Tooling**: prefer `mount_remote_specs` for remote access; fall back to `gh api repos/{owner}/{repo}/contents/` for file reads.

**Outputs per satellite:**
1. **Satellite product page** (`{satellite}/.specs/brain/products/{satellite}.md`): 50-150 lines. Architecture, components, tech stack, patterns, gotchas. Every non-trivial claim cited with file path.
2. **Satellite index.md**: populated with all brain pages in that satellite's `.specs/brain/`
3. **HQ product summary** (`agent_workflows/.specs/brain/products/{satellite}.md`): rewritten as pointer — 20-40 line summary of what the product does + link to satellite brain for depth. Not a duplicate.
4. **Test**: run `build_brain_context()` against 5 real open/recent GitHub issue titles from that satellite. Verify ≥4 return ≥2 pages.

**What satellite missions do NOT touch:**
- Entity pages (HQ-owned per SPEC-AW-310 §4.2 — updated separately if needed)
- Cross-product lesson pages (HQ-owned)
- Other satellites' brains

### 4.2 Orchestration

1. XO creates 11 GitHub issues in `agent_workflows` in priority order, labelled `mission:brain-rewrite`
2. After Phase 0b CRITIC PASS, XO dispatches satellite #1 via `/pcos hitl-app <issue#>`
3. After satellite #1 CRITIC PASS, XO dispatches satellite #2. Strictly serial — one at a time
4. If a satellite CRITIC returns DEFECT, XO fixes P0/P1s before dispatching next

**Priority order (most active first):**

| # | Satellite | Notes |
|---|---|---|
| 0 | agent_workflows | Gold standard — XO does directly (Phase 0a+0b) |
| 1 | hitl-app | Most active, most agents dispatched |
| 2 | hitl-shin-relay | Backend relay, active missions |
| 3 | ai_homeworkmarker | Active Flutter satellite |
| 4 | voice_chat | Active Flutter satellite |
| 5 | resume-tailor | Active, own stack |
| 6 | shin-web | Next.js + digital twin |
| 7 | hitl-web | Landing + docs |
| 8 | hitl-cli | SDK client |
| 9 | hitl-channel | Claude Code plugin |
| 10 | shin_hedge_fund_trader | Trading bot |
| 11 | ai_assistant | Field kit CLI |

**Pace:** ~1 satellite per day. No rush. CRITIC-verified before moving to next.

# 5. Acceptance Criteria

- [ ] Phase 0a: tokenizer tests pass (red→green). `search_section` matches hyphenated/underscored entity names. `get_lesson_pages` matches by `products:` frontmatter.
- [ ] Phase 0b: `products/agent_workflows.md` rewritten from actual sources. CRITIC samples 10 claims, ≥9 cite a real file path. CRITIC picks 5 real issue titles, ≥4 return ≥2 brain pages.
- [ ] Each satellite: product page 50-150 lines, every claim sourced, satellite index.md populated, HQ summary is a pointer. Same CRITIC test bar as Phase 0b.
- [ ] All 12 satellites completed and CRITIC-verified independently.

# 6. Ongoing Brain Maintenance (KISS/DRY)

**Brain drain is NOT a separate Librarian job.** Each pCoS drains its own satellite's `_pending/` as part of its daily roadmap review (already runs daily per satellite via cron). No new infrastructure needed.

**pCoS daily roadmap review now includes:**
1. Review roadmap + open issues (existing)
2. Check `.specs/brain/_pending/` — if files exist, merge actionable lessons into curated pages, delete boilerplate, update index (NEW)
3. Send strategic proposal to CEO (existing)

**What remains HQ-only (Librarian scope):**
- Cross-reference updates between entity pages (SPEC-AW-310 §5.3 item 2)
- Cross-product synthesis (updating HQ summaries from satellite content, §5.3 item 4)
- Entity page curation (HQ-owned, not satellite scope)
- Compiled truth / dream cycle / entity tiering — future improvements

# 7. SPEC-AW-310 Status

Until this spec's acceptance criteria are CRITIC-verified:
- SPEC-AW-310 acceptance criteria #3 (curated product pages), #4 (curated lessons), #7 (agent dispatch injects relevant pages), #10 (knowledge compounds) revert to `[ ]`
- SPEC-AW-310 status: `Requires-Verification`
- This spec (310b) is the authoritative acceptance track for empire brain content quality
