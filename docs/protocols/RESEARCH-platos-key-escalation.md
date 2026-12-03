# Plato's Key and automatic escalation (research note, ol-206)

Owner's request (2026-12-02): read Hazy Research's "Plato's Key"
(<https://hazyresearch.stanford.edu/blog/2026-11-25-platos-key>, Cheng, Liu,
Yau, Ré, 2026-11-25) and see whether, together with the code-complexity
measurement we already have, it can drive automatic escalation: deciding when
a turn or task should go to a stronger model or the expert.

## What the post shows

- **One LLM can use another's hidden state.** Take the donor model's hidden
  state at a subject token ("France"), map it with one orthogonal rotation
  and one global scale (closed-form Procrustes, fit on fewer than 5,000
  facts both models recall), and swap it in for the recipient's state at its
  own subject token ("Germany"). The recipient then answers "Paris".
- **Numbers.** 12 base LLMs, eight families, 1.5B to 27B, 20 pairs, 8,800
  facts over 16 relations:
  - Median transfer is 41%, against 55% for swapping in the recipient's own
    state ("self-swap"), so 73% retained. Cross-family pairs do as well as
    same-family ones.
  - Ridge regression, whitened rotations and an MLP map rarely do better.
- **Where.** The useful layer is at 22 to 38% of the recipient's depth.
  Geometric similarity (mKNN) points at the first 5% instead, and choosing
  layers that way transfers a tenth as well. Similar is not interchangeable.
- **Chains and compression.**
  - Rotations compose: A to B to C keeps a median 99% of the direct A to C.
  - 256 principal components keep 74%; 16 components keep 4%.
  - Together these suggest a shared, lower-dimensional space.
- **Dark memories.** Of the facts a recipient misses (and the donor knows),
  56% are stored but not recalled. The recipient gets them right with three
  examples, with a paraphrase, or when ranking up to 50 candidates.
  A rotated donor key recovers 18% of those; controls recover at most 1.1%.
  So some recall failures are a poor key, not missing knowledge.
- **Scope.** Factual recall only (subject to attribute), base models only, and
  white-box access to both models' activations. Multi-hop reasoning,
  post-trained models and larger models are named as open.

## What it can and cannot do for escalation

**Directly, nothing in Cerebriline today.** The method needs both models'
hidden states at chosen layers. Cerebriline talks to models over HTTP: Ollama,
cloud providers, xOllama. No hidden states are exposed, cloud models never
will expose them, and our models are post-trained, which the post does not
cover. A key swap between the session's model and the expert is engine work
(opencoti), not harness work, and it would apply to factual lookups, not to
the reasoning that most escalations are about.

**Indirectly, one finding is usable now: the dark memories.** More than half
of the recall misses were "the model has it, the question did not reach it".
Three cheap text-level checks found them: a few examples, a paraphrase, and a
ranking among candidates. In coding sessions this matches a failure we see:
a wrong API or flag name, a misremembered library signature, an invented
option. A stronger model is expensive. Rephrasing the lookup to the same
model, or handing it a short ranked list of candidates (from the docs tools,
the Library, or the code itself), is cheap, and the post says it often works.

**The complexity walker answers a different question.** It measures how hard
the code is to read (SonarSource-style cognitive complexity, scale
0-4 / 5-14 / 15-24 / 25-59 / 60+). Our own rule stands: it is a tiebreaker in
the brief and the assessment, not evidence that escalation is warranted
(`runtime/escalation/assessment.ts`, `extensions/complexity/walker.ts`).
Plato's Key says nothing about code difficulty, so the two do not combine into
one score. They can split one decision.

> I read "the MIT library we already have for measuring coding complexity"
> as the cognitive-complexity walker. If it is a different library, the
> split below still holds, and that library takes the walker's place.

## Proposal: tell recall failures from capacity failures before escalating

When the struggle detector fires, or the model asks to escalate, the
assessment already counts failures, discarded transactions and complexity.
Add one more question: **does this look like a recall failure, or like a
capacity failure?**

- **Recall failure:** the same symbol, flag, path or API is wrong across
  attempts; errors are "unknown option", "no such export", "is not a
  function", "module not found"; the files in play are of low or moderate
  complexity.
  **Response:** a reframe tier on the same model, before any escalation:
  - one turn that states the failing lookup as a question;
  - candidates where there are any (the package's exports, `--help`, the
    Library, context7);
  - "pick from these" instead of "recall".

  This is the post's paraphrase / ranking check, done in text. It costs one
  turn.
- **Capacity failure:** many discarded transactions with different errors,
  high or very high complexity in the files in play, long thinking without
  convergence.
  **Response:** the escalation we have (offer, then the expert), with
  complexity in the brief as now.

The reframe tier runs at most once per symbol. If the same symbol fails
again after it, that is evidence for escalation and goes into the brief
("reframed once with candidates X, Y; still failing").

### Before building it: measure

The 365-run tool-failure census and the 360-run struggle replay are on disk
([[tool-failure-census-365-runs]]). Steps:

1. Tag each run that reached the struggle trigger or an escalation:
   recall-shaped (a repeated identifier error) or not.
2. For the recall-shaped ones, replay the turn before escalation with a
   reframe turn, on the same model, and count recoveries.
3. Build the reframe tier only if it recovers a meaningful share (the post's
   text checks found 56% of misses were recoverable in its setting; ours will
   differ) at a fraction of an escalation's cost.

### Measured (2026-12-03): step 1 says no

Tagging only, no model runs (scripts in
`<spool>/manic-harness/plato-206/`):

- **Harness, 454 runs.** The shipped trigger or `escalate` fires in 268
  runs, and 122 of them were lost. Only 7 lost struggles are recall-shaped,
  and all 7 are the editor's "text not found". The editor's refusal already
  shows the diverging lines, which is the candidate list. The identifier
  errors in lost runs are not recall:
  - `initClouds` / `this.sX` / `bs` are the planted bug, as the oracle
    reports it;
  - `document is not defined` is browser code run in Node;
  - `Cannot find module` names the model's own scratch files.
- **pandorum, 336 sessions, 17,122 tool results.**
  - About 20 calls named invented cmdlets (`Extract-Content`, `Where-Name`,
    `Get-CimProcess`…).
  - About 10 named a tool as a shell command (`check_file`,
    `lsp__restart_server`).
  - Most "not recognized" errors are 57 fragments of a script that reached
    the wrong shell (`-e`, `.Length`, `-replace`): a shell-dialect problem.

Even if a reframe turn rescued every one of them, it would fire on a few
percent of struggles. That is below the "meaningful share" step 3 asks for,
so steps 2 and 3 are not run and the reframe tier is not built. The one
cheap thing the data does suggest is narrower: when PowerShell says a cmdlet
is not recognized, the shell tool can name the nearest real one
(`Get-Command` on the verb or noun). That is the ranking check, with no
extra turn.

Do not loosen the struggle trigger for this ([[dont-loosen-the-struggle-trigger]]).
The reframe tier sits after it fires, not in place of it.

### Later, engine side (opencoti, not Cerebriline)

If opencoti exposes the hidden state at a chosen layer, two things in the
post become possible for local models:

- **A probe for "knows but cannot recall".** Rank the candidates by the
  recipient's own retrieval from a rotated key, as the dark-memory check
  does. It would route reframe versus escalate without a turn.
- **Latent hand-off.** A rotation into a shared 256-dimension space instead of
  a text brief. This is far off, and only for pairs of local models.

Both depend on the post-trained and multi-hop cases the authors list as open,
so they wait on that work. Put them on the engine roadmap through xOllama, not
in a Cerebriline plan.

## Summary

Plato's Key is evidence that representations transfer between models, and that
many factual misses are retrieval failures. It is not an escalation signal
Cerebriline can compute. The usable part is to separate recall-shaped
struggles, which get one cheap reframe on the same model, from capacity
struggles, which escalate as now. The step to take first is a replay
measurement on the runs we already have.
