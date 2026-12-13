# Does the draft help reviewers read changes to main.ts?

Research only. Both drafts are inactive unless the owner explicitly selects one
for a trial. Exclude this file from routine standards reviews.

## Proposed coordinator prompt

Replace `#P` with the spec number when the tickets are ready.

```text
$t3-implement-spec #P
Open one T3 Code thread per ticket, sequentially on one branch.
For this spec only, copy the following instruction into each implementer's
handoff and apply it to the final branch review too.

At every /code-review, give the Standards reviewer the short draft from
thoughts/research/main-review.md as extra guidance. Pass just that excerpt.
Keep the usual Standards and Spec checks. Mark draft observations separately.
Cite a line and what gets harder to understand, or say "none". Never block
or change code solely on a draft observation. Return the observations to the
coordinator with the reviewed commit and reviewer model and effort if known.
```

## How to judge the trial

Before reading the findings, Dan notes where he hesitated in one ticket diff.
What did the review catch, miss or flag needlessly?

To test whether the draft helped, give fresh reviewers the same diff, model,
effort and ordinary review instructions. Give one neither draft, one the short
draft and one the long draft. Keep the research file and earlier findings out of
their context. Compare with Dan’s notes. A single review cannot tell us what the
reviewer would have caught anyway.

## Short draft

```markdown
# Coding preferences (draft)

For discussion only until Dan approves.

Flag a preference only when you can show what gets harder to follow.

- Can you tell what a file does from its name and first screen?
- Would you know where to change this behaviour from the file and function
  names?
- Prefer callers before helpers when that makes the flow easier to read.
- Keep types inline until a name adds meaning, avoids repetition or clarifies
  nesting.
- In an Effect chain, can you tell what each step receives and returns?
- Test one behaviour through the highest practical public interface. Would the
  test catch broken production wiring?
```

## Long draft

```markdown
# Coding preferences (draft)

Pending Dan’s review. Until approved, use these notes for discussion only.

Treat the preferences as judgment calls. Point to the line where the reader
loses the thread and explain what a change would make easier to understand.

## Two ways to test readability

- **Open a file.** Can I tell what it owns from the name and first screen?
- **Start with a task.** If I wanted to change when we publish, could I predict
  where to look? Can I follow the names there from the entry point?

## General preferences

- **Lead with the caller.** Show the main operation before its details when that
  helps the reader. In TypeScript, function declarations can make this easier.
  Keep startup at the bottom when values must be initialized first.
- **Keep types close to their use.** Prefer an inline type while the enclosing
  definition is easy to scan. Give it a name when it expresses a useful concept,
  is reused, or the nesting obscures the surrounding fields.
- **Test one behaviour through the highest practical public interface.** Replace
  only what the test needs to control or observe. If a test rebuilds production
  setup, ask whether it would still pass if that setup broke.
- **Write for the person maintaining the code.** When an unfamiliar idiom makes
  a recurring task clearer, teach it once. When it adds work for the reader,
  look for a simpler expression. Only Dan can confirm what he finds easy to
  read.

## Effect notes from reading main.ts

- In `Setup<R>`, Dan preferred seeing the services, errors and requirements
  inline. A one-use `RunLayer<R>` would hide exactly what he wanted to see.
- `Effect.flatMap(liveSetup(flags), oneRun)` became clear once we identified the
  value passed between the two steps. The same idea applies to other chains. Can
  the reader tell what each step receives?
- **Open question.** Could the missing S3 credentials test exercise the same
  setup as `live()` and still prove that no session was read and no page was
  requested? We have yet to decide whether `withPublisher` earns its place.
```
