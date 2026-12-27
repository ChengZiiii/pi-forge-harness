# Choose a migration after inventory

Run `node tests/offline/dynamic-example.mjs migration` and `node tests/offline/dynamic-example.mjs migration-revision` from the built development checkout. These are **alternative replays**, not a reason to launch a second root in a real migration. The isolated project has a brief, an inventory Worker with messaging, a file editor and a fixed suite checking both marker files. They model a key rename; replace the fixture roles and checks with real bindings before using this pattern elsewhere.

If the only choice is between two known mappings, branch with `if` on the survey result. Here the owner must choose the mapping after seeing the inventory. The independent typed fact is for recording the finding, not for granting permission to migrate. If the mapping actually depends on that answer, sequence the ask before the hole instead of using these parallel branches.

## Program, frozen bindings and answer fragment (in order)

```json
{
  "v": 1,
  "limits": {
    "steps": 16,
    "parallel": 2,
    "attempts": 12,
    "seconds": 600,
    "fills": 1
  },
  "body": [
    {
      "id": "survey",
      "op": "stage",
      "mode": "solo",
      "group": "survey",
      "args": {}
    },
    {
      "id": "plan",
      "op": "parallel",
      "branches": {
        "facts": [
          {
            "id": "known",
            "op": "ask",
            "ref": "legacy"
          }
        ],
        "mapping": [
          {
            "id": "next",
            "op": "hole",
            "inputs": {
              "legacy": "survey"
            },
            "returns": "bool",
            "groups": [
              "migrate"
            ],
            "checks": [],
            "maxSteps": 2,
            "maxFills": 1
          }
        ]
      }
    }
  ],
  "final": [
    "suite"
  ]
}
```

```json
{
  "roles": [
    "fixture-question",
    "fixture-editor"
  ],
  "modules": {},
  "inputs": {},
  "questions": {
    "legacy": {
      "prompt": "Does the survey identify legacy keys?",
      "answer": "bool"
    }
  },
  "groups": {
    "survey": {
      "mode": "solo",
      "inputs": {},
      "result": "job",
      "tasks": {
        "job": {
          "role": "fixture-question",
          "description": "SURVEY_KEYS Ask which inventory, write legacy to inventory.txt, return JSON true.",
          "dependencies": [],
          "acceptance": [
            "receipt"
          ],
          "resources": [
            "inventory.txt"
          ],
          "output": "bool",
          "attempts": 1
        }
      }
    },
    "migrate": {
      "mode": "solo",
      "inputs": {
        "legacy": "bool"
      },
      "result": "job",
      "tasks": {
        "job": {
          "role": "fixture-editor",
          "description": "MIGRATE_KEYS Write renamed to migration.txt for legacy keys and return JSON true.",
          "dependencies": [],
          "acceptance": [
            "receipt"
          ],
          "resources": [
            "migration.txt"
          ],
          "output": "bool",
          "attempts": 1
        }
      }
    }
  },
  "artifacts": {
    "inventory": "inventory.txt",
    "migration": "migration.txt"
  },
  "checks": {
    "suite": {
      "entry": "suite.mjs",
      "args": [],
      "cwd": ".",
      "timeout": 10,
      "artifacts": [
        "inventory",
        "migration"
      ]
    }
  }
}
```

```json
{
  "body": [
    {
      "id": "migrate",
      "op": "stage",
      "mode": "solo",
      "group": "migrate",
      "args": {
        "legacy": "legacy"
      }
    }
  ],
  "return": "migrate"
}
```

## Owner actions

The following is a call transcript in JavaScript notation. Names on the right are values from the current session, not literal IDs. Use the three JSON blocks above for `program`, `bindings` and `fragment`. Inspect the current request and evidence before each response. None of these answers grants authority.

```js
const draft = JSON.stringify({objectId:'survey', targetId:'report', objective:'Migrate legacy keys',
  source:{kind:'file', path:'brief.md'}, program:JSON.stringify(program), bindings:JSON.stringify(bindings)})
const preview = await dynamic_prepare({draft}) // no Worker, check or start
// Following the existing launch decision, use the returned runId (not the preview ref).
const waiting = await dynamic_status({runId})
const worker = waiting.workerQuestions.find(q => q.question === 'Which inventory?')
await answer_worker_question({question_id:worker.questionId, answer:'LEGACY_KEYS'})
// The original Worker resumes. Inspect inventory.txt and the receipt before answering.
const view = await dynamic_status({runId})
const ask = view.pending.find(p => p.kind === 'ask' && !p.userOnly && p.ref === 'legacy')
const hole = view.pending.find(p => p.kind === 'hole')
await dynamic_respond({action:'answer',runId,requestId:ask.requestId,value:'true'})
await dynamic_respond({action:'fill',runId,requestId:hole.requestId,value:JSON.stringify(fragment)})
```

Expected: one survey attempt despite the Worker pause, one mapping, one successful suite. A Worker ID is not a request ID. An ask uses a serialized JSON value; a hole uses a serialized typed fragment. For a user preference or scope change, ask the user instead. A question marked `[user]` is user-only; follow its displayed action. If the owner receives an unknown or stale request, refresh status, do not guess an ID.

## Alternative: repair an incorrect output contract

The second fixture knows the mapping up front. Use the same limits, bindings and final check but replace the body with the following sequence. Initially set `bindings.groups.migrate.tasks.job.output` to `"string"` by mistake. The survey still succeeds; the first mapping returns malformed data without writing. Preserve the blocked run and correct only the output contract. No hole or planned question is needed in this variant.

```json
[
  {
    "id": "survey",
    "op": "stage",
    "mode": "solo",
    "group": "survey",
    "args": {}
  },
  {
    "id": "migrate",
    "op": "stage",
    "mode": "solo",
    "group": "migrate",
    "args": {
      "legacy": "survey"
    }
  }
]
```

```js
bindings.groups.migrate.tasks.job.output = 'bool'
const correction = JSON.stringify({program:JSON.stringify(program), bindings:JSON.stringify(bindings)})
const review = await dynamic_prepare({predecessor:runId,draft:correction})
// Expect handoff and diff.reuse['body/survey']; check invalidations and remaining budget.
if (review.status !== 'handoff') throw Error('Review only: inspect differences; do not continue')
const successor = await dynamic_respond({action:'continue',runId,draft:correction,review:review.review})
if (successor.status !== 'continued') throw Error('Recheck predecessor and evidence before retrying')
await dynamic_status({runId:successor.root})
```

Preview must not dispatch. Continue with the **identical** draft and current review only within authority. Expect a linked successor, one survey across both runs, one failed and one corrected mapping, one successful suite. Changed inventory or invalid evidence is not reusable; reconcile unknown writes first. A different authorization decision belongs to the user.
