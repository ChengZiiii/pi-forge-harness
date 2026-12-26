# Four modules: a bounded pipeline

This is an isolated fixture, not a claim about an existing project. In a development checkout run `node tests/offline/dynamic-example.mjs modules` after building. For a manual replay, create `brief.md`, four module files, a `suite.mjs` fixed checker and an available `fixture-editor` Pi role in the isolated project before preparing. The role must have the ordinary read/write tools needed for these files. No paths, roles or permissions are granted by this document. The checker must read `delivery.md` and the four module files, verify the desired fixture state and exit nonzero on failure; it runs once at the final join.

Freeze the following JSON as `program` and `bindings` (serialize each separately as a JSON string in the `dynamic_prepare` draft). The shared output is owned only by `report`; module claims are resolved from `moduleArg`. All four fixture files have a confirmed defect. Inspect once, then pass that finding into the patch stage. Each patch reads the current module file, replacing the defect with `fixed` or leaving a specific diagnostic for one correction. Return false for incomplete work. A second false blocks the run. The inspection remains an input to both rounds; only the incomplete patch is repeated.

## Program

```json
{
  "v": 1,
  "limits": {
    "steps": 32,
    "parallel": 2,
    "attempts": 16,
    "seconds": 600
  },
  "body": [
    {
      "id": "rows",
      "op": "map",
      "over": "modules",
      "max": 4,
      "parallel": 2,
      "body": [
        {
          "id": "needs",
          "op": "stage",
          "mode": "solo",
          "group": "inspect",
          "args": {
            "module": "item"
          }
        },
        {
          "id": "repairLoop",
          "op": "repeat",
          "max": 2,
          "body": [
            {
              "id": "fix",
              "op": "stage",
              "mode": "solo",
              "group": "patch",
              "args": {
                "module": "item",
                "finding": "needs"
              }
            }
          ],
          "until": "fix"
        }
      ]
    },
    {
      "id": "deliver",
      "op": "stage",
      "mode": "solo",
      "group": "report",
      "args": {
        "results": "rows"
      }
    }
  ],
  "final": [
    "suite"
  ]
}
```

## Frozen bindings

```json
{
  "roles": [
    "fixture-editor"
  ],
  "modules": {
    "slow": [
      "slow.txt"
    ],
    "fast": [
      "fast.txt"
    ],
    "repair": [
      "repair.txt"
    ],
    "last": [
      "last.txt"
    ]
  },
  "inputs": {
    "modules": {
      "type": {
        "list": "module",
        "max": 4
      },
      "value": [
        "slow",
        "fast",
        "repair",
        "last"
      ]
    }
  },
  "questions": {},
  "groups": {
    "inspect": {
      "mode": "solo",
      "inputs": {
        "module": "module"
      },
      "result": "job",
      "tasks": {
        "job": {
          "role": "fixture-editor",
          "description": "Inspect the named module and return JSON true when it needs repair; do not write.",
          "dependencies": [],
          "acceptance": [
            "receipt"
          ],
          "resources": [],
          "output": "bool",
          "attempts": 1,
          "moduleArg": "module"
        }
      }
    },
    "patch": {
      "mode": "solo",
      "inputs": {
        "module": "module",
        "finding": "bool"
      },
      "result": "job",
      "tasks": {
        "job": {
          "role": "fixture-editor",
          "description": "Apply the identified repair to the named module file. A partial fix leaves a diagnostic there. Read it before correcting. Return JSON true only when fixed.",
          "dependencies": [],
          "acceptance": [
            "receipt"
          ],
          "resources": [],
          "output": "bool",
          "attempts": 1,
          "moduleArg": "module"
        }
      }
    },
    "report": {
      "mode": "solo",
      "inputs": {
        "results": {
          "list": "bool",
          "max": 4
        }
      },
      "result": "job",
      "tasks": {
        "job": {
          "role": "fixture-editor",
          "description": "Write one delivery.md summarizing the four receipts; return JSON true.",
          "dependencies": [],
          "acceptance": [
            "receipt"
          ],
          "resources": [
            "delivery.md"
          ],
          "output": "bool",
          "attempts": 1
        }
      }
    }
  },
  "artifacts": {
    "delivery": "delivery.md"
  },
  "checks": {
    "suite": {
      "entry": "suite.mjs",
      "args": [],
      "cwd": ".",
      "timeout": 10,
      "artifacts": [
        "delivery"
      ]
    }
  }
}
```

Prepare with `objectId` and `targetId` unique in the session, `objective` describing the delivery, `source:{"kind":"file","path":"brief.md"}`, and the serialized program and bindings. Preparation only previews; use the host's existing start control after reviewing the preview. The maximum is 19 steps and 14 attempts including the one final check (map + four × [inspect + repeat + two patches] + report + suite).

## Expected fixture receipts

With two seats, hold `slow` inspect until `fast` has completed its patch: the fast branch can advance before slow returns. Make `repair` return true from inspect, then false and true from its two patch rounds. Other modules return true from inspect and true from their single patch. Expect four inspect receipts, five patch receipts, one report receipt, one final check, and one `delivery.md`. Confirm the report stage starts only after all four item receipts; inspect the actual receipt IDs and timestamps, not model prose. Each item holds only its module claim; report alone holds `delivery.md`.

The same inspection feeds both repair rounds; the other three completed patches remain untouched. On a downstream technical revision, reuse an accepted inspection only if its identity, inputs, dependencies, artifacts and check digests still match; inspect the successor's reuse receipts. Do not count a stale inspection as reused or re-dispatch valid investigation merely to create an extra report.
