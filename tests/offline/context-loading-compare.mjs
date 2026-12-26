import assert from 'node:assert/strict';

function systemMessages(request) {
  return (request.messages ?? []).filter(message => message.role === 'system');
}

function metrics(artifact) {
  let systemUtf8Bytes = 0;
  for (const message of artifact.firstRequestSystemMessages ?? []) {
    const content = typeof message.content === 'string'
      ? message.content
      : (message.content ?? []).map(part => part.text ?? '').join('');
    systemUtf8Bytes += Buffer.byteLength(content, 'utf8');
    for (const [section, value] of Object.entries(message.sections ?? {})) {
      // Pi's system-message tool section is declaration scaffolding. The full
      // structured declaration payload is measured separately below.
      if (section !== 'tools' && value !== null) systemUtf8Bytes += Buffer.byteLength(value, 'utf8');
    }
  }
  const toolDeclarationUtf8Bytes = artifact.declarationUtf8Bytes;
  return {
    systemUtf8Bytes,
    toolDeclarationUtf8Bytes,
    totalUtf8Bytes: systemUtf8Bytes + toolDeclarationUtf8Bytes,
    renderedSystemUtf8BytesIncludingToolSection: artifact.systemMetrics.renderedTextUtf8Bytes,
  };
}

function normalizedSystem(messages) {
  const serialized = JSON.stringify(messages)
    .replaceAll('compare-disabled', '<compare-run>')
    .replaceAll('compare-fallback', '<compare-run>');
  return JSON.parse(serialized);
}

function firstDifference(left, right) {
  const a = Buffer.from(JSON.stringify(left), 'utf8');
  const b = Buffer.from(JSON.stringify(right), 'utf8');
  let commonPrefixBytes = 0;
  while (commonPrefixBytes < a.length && commonPrefixBytes < b.length && a[commonPrefixBytes] === b[commonPrefixBytes]) commonPrefixBytes++;
  return { leftBytes: a.length, rightBytes: b.length, commonPrefixBytes };
}

function declarationBytes(declarations) {
  const stable = declarations.map(({ name, description, parameters, exposure }) => ({ name, description, parameters, exposure }));
  return Buffer.byteLength(JSON.stringify(stable), 'utf8');
}

function requestSnapshot(request) {
  return {
    system: request.system,
    declarationUtf8Bytes: request.declarationUtf8Bytes,
    declarationOrder: request.declarationOrder,
    activeToolOrder: request.activeAtProvider,
    messages: request.messages,
  };
}

function assertSameToolSurface(expected, actual, label) {
  assert.deepEqual(actual.activeToolOrderAtSessionStart, expected.activeToolOrderAtSessionStart, `${label}: active tool order changed`);
  assert.deepEqual(actual.declarationOrderAtFirstProviderCall, expected.declarationOrderAtFirstProviderCall, `${label}: declaration order changed`);
  assert.deepEqual(actual.toolContracts, expected.toolContracts, `${label}: legacy tool names, exposure, or parameter schemas changed`);
  assert.deepEqual(actual.effectiveRoles, expected.effectiveRoles, `${label}: effective role list changed`);
}

function assertSubsequence(expected, actual, label) {
  let cursor = 0;
  for (const name of expected) {
    const found = actual.indexOf(name, cursor);
    assert(found !== -1, `${label}: baseline tool missing or reordered: ${name}`);
    cursor = found + 1;
  }
}

/**
 * The protected baseline predates downstream additive tools (currently the
 * Dynamic group). Every baseline tool must keep its contract and relative
 * order; extra tools are reported separately, never silently equated.
 */
function assertBaselineSurfacePreserved(baseline, current, label) {
  for (const [name, contract] of Object.entries(baseline.toolContracts)) {
    assert.deepEqual(current.toolContracts[name], contract, `${label}: baseline tool contract changed: ${name}`);
  }
  assertSubsequence(baseline.activeToolOrderAtSessionStart, current.activeToolOrderAtSessionStart, `${label} active order`);
  assertSubsequence(baseline.declarationOrderAtFirstProviderCall, current.declarationOrderAtFirstProviderCall, `${label} declaration order`);
  assert.deepEqual(current.effectiveRoles, baseline.effectiveRoles, `${label}: effective role list changed`);
}

function checkedScenario(scenario, label) {
  assert(scenario, `${label}: missing scenario`);
  assert.equal(scenario.requests.length, 6, `${label}: expected six scripted provider requests`);
  assert.equal(scenario.prompts, 4, `${label}: expected four explicit user prompts`);
  assert.equal(scenario.failedWorkflowCalls, 1, `${label}: expected one failed workflow fixture call`);
  assert.equal(scenario.unsupportedPrepareCalls, 1, `${label}: expected one refused forge_prepare attempt`);
  assert.deepEqual(scenario.networkEvents, [], `${label}: network attempt observed`);
  assert.deepEqual(scenario.settingsBefore, scenario.settingsAfter, `${label}: isolated settings changed during the run`);
  const reference = scenario.requests[0];
  const firstSystem = systemMessages(reference);
  for (const request of scenario.requests.slice(1)) {
    assert.deepEqual(request.activeAtProvider, reference.activeAtProvider, `${label}: active tools changed during the scripted history`);
    assert.deepEqual(request.declarationOrder, reference.declarationOrder, `${label}: declarations changed during the scripted history`);
    assert.deepEqual(normalizedSystem(systemMessages(request)), normalizedSystem(firstSystem),
      `${label}: a later request received a changed system-message projection`);
  }
  const unrelatedSystem = systemMessages(scenario.requests[5]);
  const failureSentinel = 'CONTEXT_LOADING_FAILED_HISTORY_SENTINEL';
  assert(JSON.stringify(scenario.requests[5].messages).includes(failureSentinel), `${label}: failure fixture did not remain in ordinary conversation history`);
  assert(!JSON.stringify(unrelatedSystem).includes(failureSentinel), `${label}: failure history was injected into system messages`);
  const systemText = JSON.stringify(scenario.requests.map(request => systemMessages(request)));
  for (const fullTutorialMarker of ['Plan control:', 'Crew control:', 'Swarm control:', '/plan approve-run <object>']) {
    assert(!systemText.includes(fullTutorialMarker), `${label}: full workflow tutorial was injected into system context (${fullTutorialMarker})`);
  }
  return {
    providerRequests: scenario.requests.length,
    requests: scenario.requests.map(({ system, declarationOrder, declarationUtf8Bytes, messages }, index) => {
      const previous = scenario.requests[index - 1]?.messages;
      const diff = previous && firstDifference(previous, messages.slice(0, previous.length));
      return { system, declarationOrder, declarationUtf8Bytes, historyPrefix: diff && { ...diff,
        firstDifferenceByte: diff.commonPrefixBytes === diff.leftBytes && diff.leftBytes === diff.rightBytes ? null : diff.commonPrefixBytes } };
    }),
    explicitPrompts: scenario.prompts,
    firstTurnSystem: scenario.requests[0].system,
    firstTurnDeclarationUtf8Bytes: declarationBytes(scenario.requests[0].declarations),
    unrelatedAfterFailureSystem: scenario.requests[5].system,
    systemProjectionStableAfterFailure: JSON.stringify(firstSystem) === JSON.stringify(unrelatedSystem),
    failureHistoryRemainsConversationOnly: JSON.stringify(scenario.requests[5].messages).includes(failureSentinel)
      && !JSON.stringify(unrelatedSystem).includes(failureSentinel),
    failedWorkflowCalls: scenario.failedWorkflowCalls,
    unsupportedPrepareCalls: scenario.unsupportedPrepareCalls,
    activeToolOrder: reference.activeAtProvider,
    declarationOrder: reference.declarationOrder,
    networkEvents: scenario.networkEvents,
  };
}

/** Compare current real-Pi request evidence with the immutable same-version artifact. */
export function compareContextLoading({ baseline, current, closedScenario, selectedScenario }) {
  assert.equal(baseline.schema, 'pi-forge-context-loading-baseline/v1', 'unexpected protected baseline schema');
  assert.deepEqual(current.versions, baseline.versions, 'Pi host or local SDK version differs from the protected baseline');
  assertBaselineSurfacePreserved(baseline, current, 'current default run');
  assertSameToolSurface(current, closedScenario.artifact, 'closed scenario first turn');
  assertSameToolSurface(current, selectedScenario.artifact, 'search-disabled fallback scenario first turn');

  const baselineMetrics = metrics(baseline);
  const currentMetrics = metrics(current);
  assert(currentMetrics.totalUtf8Bytes < baselineMetrics.totalUtf8Bytes,
    `default first-turn context did not shrink: ${currentMetrics.totalUtf8Bytes} >= ${baselineMetrics.totalUtf8Bytes}`);

  const closed = checkedScenario(closedScenario, 'closed mode');
  const selected = checkedScenario(selectedScenario, 'search-disabled fallback mode');
  assert.deepEqual(selected.activeToolOrder, closed.activeToolOrder, 'search-disabled fallback mode changed active tools');
  assert.deepEqual(selected.declarationOrder, closed.declarationOrder, 'search-disabled fallback mode changed declarations');
  assert.deepEqual(normalizedSystem(requestSnapshot(selectedScenario.requests[0])), normalizedSystem(requestSnapshot(closedScenario.requests[0])),
    'search-disabled fallback mode changed the first model-visible request context or tool surface');

  const systemPrefix = firstDifference(baseline.firstRequestSystemMessages, current.firstRequestSystemMessages);
  const baselineDeclared = new Set(baseline.declarationOrderAtFirstProviderCall);
  const addedToolsSinceBaseline = current.declarationOrderAtFirstProviderCall.filter(name => !baselineDeclared.has(name));
  return {
    addedToolsSinceBaseline,
    baseline: baselineMetrics,
    currentDefault: currentMetrics,
    deltaUtf8Bytes: {
      system: currentMetrics.systemUtf8Bytes - baselineMetrics.systemUtf8Bytes,
      toolDeclarations: currentMetrics.toolDeclarationUtf8Bytes - baselineMetrics.toolDeclarationUtf8Bytes,
      total: currentMetrics.totalUtf8Bytes - baselineMetrics.totalUtf8Bytes,
    },
    defaultReductionPercent: Number(((baselineMetrics.totalUtf8Bytes - currentMetrics.totalUtf8Bytes) / baselineMetrics.totalUtf8Bytes * 100).toFixed(2)),
    legacyToolsAndOrderPreserved: true,
    baselineToolsRetained: Object.keys(baseline.toolContracts).length,
    firstRequestSystemMessageDifference: systemPrefix,
    closedScenario: { ...closed, discoveryRounds: 0 },
    searchDisabledFallbackScenario: {
      ...selected,
      selected: true,
      effective: false,
      reason: 'native tool_search explicitly excluded',
    },

    actualTokenAndCacheReadings: 'not measured; UTF-8 byte counts only',
  };
}
