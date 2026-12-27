# Review from a session message

Prerequisites: a trusted main session with a user request, the built-in read-only `Explore` listed in the loaded `Agent` description or `subagent_type` parameter and an existing `scripts/check.mjs` that independently checks the project invariant under review, needs no generated files, and exits nonzero on failure. Substitute verified project values only. This example neither creates files nor establishes that a review is correct.

If the catalog is hidden or no suitable role is listed, ask for the exact canonical name; don't search private directories or submit a probe. Adapt the full draft before preparing, correct errors in place and stop at `prepared` for a single preview.

Pass this object to `dynamic_prepare` (the value of `draft` alone is the `/dynamic prepare` payload). Equivalently, serialize program and bindings once each, then serialize the outer object once. Do not stringify source or put final at the top level.

```json
{
  "draft": "{\"objectId\":\"review\",\"targetId\":\"project\",\"objective\":\"Review the project invariant without editing\",\"source\":{\"kind\":\"session\"},\"program\":\"{\\\"v\\\":1,\\\"limits\\\":{\\\"steps\\\":2,\\\"parallel\\\":1,\\\"attempts\\\":2,\\\"seconds\\\":300},\\\"body\\\":[{\\\"id\\\":\\\"inspect\\\",\\\"op\\\":\\\"stage\\\",\\\"mode\\\":\\\"solo\\\",\\\"group\\\":\\\"review\\\",\\\"args\\\":{}}],\\\"final\\\":[\\\"suite\\\"]}\",\"bindings\":\"{\\\"roles\\\":[\\\"Explore\\\"],\\\"modules\\\":{},\\\"inputs\\\":{},\\\"questions\\\":{},\\\"groups\\\":{\\\"review\\\":{\\\"mode\\\":\\\"solo\\\",\\\"inputs\\\":{},\\\"result\\\":\\\"job\\\",\\\"tasks\\\":{\\\"job\\\":{\\\"role\\\":\\\"Explore\\\",\\\"description\\\":\\\"Read only. Return findings and references as one JSON string.\\\",\\\"acceptance\\\":[\\\"receipt\\\"],\\\"dependencies\\\":[],\\\"resources\\\":[],\\\"attempts\\\":1,\\\"output\\\":\\\"string\\\"}}}},\\\"artifacts\\\":{},\\\"checks\\\":{\\\"suite\\\":{\\\"entry\\\":\\\"scripts/check.mjs\\\",\\\"cwd\\\":\\\".\\\",\\\"timeout\\\":30,\\\"args\\\":[],\\\"artifacts\\\":[]}}}\"}"
}
```

## Parallel variant (replace program before serializing)

Keep `review` for the initial survey. Add three Solo groups like it with distinct briefs: `api` and `docs` each take `inputs:{"scope":"string"}`; `merge` takes `inputs:{"left":"string","right":"string"}`. Join by branch name, not step ID. Four single-attempt tasks plus one parallel node and one final check cost 6 steps and 5 attempts. Two seats are a ceiling; overlapping exclusive claims may serialize work.

```json
{"v":1,"limits":{"steps":6,"parallel":2,"attempts":5,"seconds":600},"body":[
  {"id":"survey","op":"stage","mode":"solo","group":"review","args":{}},
  {"id":"pair","op":"parallel","branches":{
    "left":[{"id":"a","op":"stage","mode":"solo","group":"api","args":{"scope":"survey"}}],
    "right":[{"id":"b","op":"stage","mode":"solo","group":"docs","args":{"scope":"survey"}}]
  }},
  {"id":"report","op":"stage","mode":"solo","group":"merge","args":{"left":"pair.left","right":"pair.right"}}
],"final":["suite"]}
```

## Evidence

`acceptance:["receipt"]` means a typed, completed Worker receipt only. Free text such as `["report is accurate"]` is not executable: keep the requirement in the description and retain independent evidence; never substitute receipt alone for a quality check. Every declared check is frozen, even if unused. Use an existing project-relative fixed entry (e.g. `.js`, `.cjs`, `.mjs`), not a shell command, interpreter or inline script. Reserve one step and attempt per final key.

Check `artifacts` lists output keys, not existing inputs. Each needs an accepted producer claiming the exact mapped file, not its directory. With `moduleArg` only the selected mapping contributes; production remains unknown until execution. Empty dependencies are valid if the check genuinely needs no generated output. No paths means project-root exclusive coordination, not write permission.
