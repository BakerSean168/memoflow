import { readFileSync } from 'node:fs';
import path from 'node:path';

// Only the pinned web build sees these sources. Fail on missing or ambiguous anchors.
export function referenceOverlay(web) {
  const src = path.join(web, 'src');
  const files = new Map();
  function edit(file, imports, changes) {
    const filename = path.join(src, file);
    let code = readFileSync(filename, 'utf8').replaceAll('\r\n', '\n');
    for (const [from, to, count = 1] of changes) {
      if (code.split(from).length !== count + 1)
        throw new Error('T3 reference overlay drift in ' + file + ' at ' + from);
      code = code.replaceAll(from, () => to);
    }
    files.set(filename, imports + '\n' + code);
  }
  edit('composerDraftStore.ts', 'import { references } from "./reference-message.mjs";', [
    [
      'const PersistedComposerThreadDraftState = Schema.Struct({',
      'const PersistedComposerThreadDraftState = Schema.Struct({\n  businessRefs: Schema.optionalKey(Schema.Array(Schema.Struct({ kind: Schema.String, id: Schema.String, name: Schema.String, source: Schema.String }))),',
    ],
    [
      'export interface ComposerThreadDraftState {',
      'export interface ComposerThreadDraftState {\n  businessRefs: ReturnType<typeof references>;',
    ],
    [
      'environmentContexts: EMPTY_ENVIRONMENT_CONTEXTS,',
      'businessRefs: [], environmentContexts: EMPTY_ENVIRONMENT_CONTEXTS,',
      2,
    ],
    [
      'draft.environmentContexts.length > 0 ||',
      'draft.businessRefs.length > 0 || draft.environmentContexts.length > 0 ||',
    ],
    [
      'draft.environmentContexts.length === 0 &&',
      'draft.businessRefs.length === 0 && draft.environmentContexts.length === 0 &&',
      2,
    ],
    [
      '      environmentContexts.length === 0 &&',
      '      references(draftCandidate.businessRefs).length === 0 && environmentContexts.length === 0 &&',
    ],
    [
      '(draft.environmentContexts?.length ?? 0) > 0 ||',
      '(draft.businessRefs?.length ?? 0) > 0 || (draft.environmentContexts?.length ?? 0) > 0 ||',
    ],
    [
      '...(environmentContexts.length > 0 ? { environmentContexts } : {}),',
      'businessRefs: references(draftCandidate.businessRefs), ...(environmentContexts.length > 0 ? { environmentContexts } : {}),',
    ],
    [
      '...(draft.environmentContexts.length > 0',
      '...(draft.businessRefs.length ? {businessRefs: references(draft.businessRefs)} : {}), ...(draft.environmentContexts.length > 0',
    ],
    [
      'environmentContexts: persistedDraft.environmentContexts',
      'businessRefs: references(persistedDraft.businessRefs), environmentContexts: persistedDraft.environmentContexts',
    ],
    [
      '  setPrompt: (threadRef: ComposerThreadTarget, prompt: string) => void;',
      '  setBusinessRefs: (target: ComposerThreadTarget, items: ReturnType<typeof references>) => void;\n  setPrompt: (threadRef: ComposerThreadTarget, prompt: string) => void;',
    ],
    [
      '        clearComposerContent: (threadRef, options) => {',
      '        setBusinessRefs: (target, items) => set(state => {\n' +
        '          const key = resolveComposerDraftKey(state, target); if (!key) return state;\n' +
        '          const draftsByThreadKey = {...state.draftsByThreadKey};\n' +
        '          const draft = {...(draftsByThreadKey[key] ?? createEmptyThreadDraft()), businessRefs:references(items)};\n' +
        '          if (shouldRemoveDraft(draft)) delete draftsByThreadKey[key]; else draftsByThreadKey[key]=draft;\n' +
        '          return {draftsByThreadKey};\n        }),\n        clearComposerContent: (threadRef, options) => {',
    ],
  ]);
  edit('hooks/useHandleNewThread.ts', '', [
    [
      '    const seedPrompt = (draftId: DraftId) => {\n' +
        '      if (options?.prompt === undefined) return;\n' +
        '      if (hasContent(draftId)) return;\n' +
        '      setPrompt(draftId, options.prompt);\n' +
        '    };',
      '    const seedPrompt = (draftId: DraftId) => {\n' +
        '      if (options?.prompt === undefined) return;\n' +
        '      if (hasContent(draftId)) return;\n' +
        '      setPrompt(draftId, options.prompt);\n' +
        '    };\n' +
        '    const seedActiveBusinessRefs = async (targetDraftId: DraftId) => {\n' +
        '      if (options?.prompt !== undefined || !window.memoFlowReferences || hasContent(targetDraftId)) return;\n' +
        '      const initial = await window.memoFlowReferences({ action: "active" }).catch(() => null);\n' +
        '      const routeTarget = getCurrentRouteTarget();\n' +
        '      if (\n' +
        '        initial?.length &&\n' +
        '        routeTarget?.kind === "draft" &&\n' +
        '        routeTarget.draftId === targetDraftId &&\n' +
        '        getDraftSession(targetDraftId)?.promotedTo == null &&\n' +
        '        !hasContent(targetDraftId)\n' +
        '      ) {\n' +
        '        useComposerDraftStore.getState().setBusinessRefs(targetDraftId, initial);\n' +
        '      }\n' +
        '    };',
    ],
    [
      '        if (\n' +
        '          routeTargetAfterWrites?.kind === "draft" &&\n' +
        '          routeTargetAfterWrites.draftId === emptyStoredDraftThread.draftId\n' +
        '        ) {\n' +
        '          return opened;\n' +
        '        }\n' +
        '        await router.navigate({\n' +
        '          to: "/draft/$draftId",\n' +
        '          params: { draftId: emptyStoredDraftThread.draftId },\n' +
        '          replace: options?.replace ?? false,\n' +
        '        });\n' +
        '        return opened;',
      '        if (\n' +
        '          !(\n' +
        '            routeTargetAfterWrites?.kind === "draft" &&\n' +
        '            routeTargetAfterWrites.draftId === emptyStoredDraftThread.draftId\n' +
        '          )\n' +
        '        ) {\n' +
        '          await router.navigate({\n' +
        '            to: "/draft/$draftId",\n' +
        '            params: { draftId: emptyStoredDraftThread.draftId },\n' +
        '            replace: options?.replace ?? false,\n' +
        '          });\n' +
        '        }\n' +
        '        await seedActiveBusinessRefs(emptyStoredDraftThread.draftId);\n' +
        '        return opened;',
    ],
    [
      '      seedPrompt(currentRouteTarget.draftId);\n' +
        '      return Promise.resolve({\n' +
        '        draftId: currentRouteTarget.draftId,\n' +
        '        threadId: latestActiveDraftThread.threadId,\n' +
        '      });',
      '      seedPrompt(currentRouteTarget.draftId);\n' +
        '      return seedActiveBusinessRefs(currentRouteTarget.draftId).then(() => ({\n' +
        '        draftId: currentRouteTarget.draftId,\n' +
        '        threadId: latestActiveDraftThread.threadId,\n' +
        '      }));',
    ],
    [
      '      await router.navigate({\n' +
        '        to: "/draft/$draftId",\n' +
        '        params: { draftId },\n' +
        '        replace: options?.replace ?? false,\n' +
        '      });\n' +
        '      return { draftId, threadId };',
      '      await router.navigate({\n' +
        '        to: "/draft/$draftId",\n' +
        '        params: { draftId },\n' +
        '        replace: options?.replace ?? false,\n' +
        '      });\n' +
        '      await seedActiveBusinessRefs(draftId);\n' +
        '      return { draftId, threadId };',
    ],
  ]);
  edit(
    'components/chat/ChatComposer.tsx',
    'import { References, useReferenceItems } from "../../references.jsx";',
    [
      [
        'items: composerMenuItems,\n    isLoading: isComposerMenuLoading,',
        'items: nativeItems,\n    isLoading: isComposerMenuLoading,',
      ],
      [
        '  const composerMenuOpen = Boolean(composerTrigger);',
        '  const businessEnabled = !!window.memoFlowReferences && !activePendingProgress && !isEditingQueuedMessage;\n' +
          '  const businessRefs = composerDraft.businessRefs ?? [];\n' +
          '  const businessItems = useReferenceItems(businessEnabled && composerTrigger?.kind === "path" ? composerTrigger.query : null, composerDraftTargetKey, businessRefs);\n' +
          '  const composerMenuItems = businessItems.length ? [...businessItems,...nativeItems] : nativeItems;\n' +
          '  const composerMenuOpen = Boolean(composerTrigger);',
      ],
      [
        '    if (item.type === "path") {',
        '    if (item.type === "business") {\n' +
          '      if (!businessEnabled || trigger.kind!=="path" || item.target!==composerDraftTargetKey || item.query!==trigger.query || businessRefs.length>=30) return;\n' +
          '      if (applyPromptReplacement(trigger.rangeStart,trigger.rangeEnd,"",{expectedText:snapshot.value.slice(trigger.rangeStart,trigger.rangeEnd)})) {\n' +
          '        useComposerDraftStore.getState().setBusinessRefs(composerDraftTarget,[...businessRefs,item.ref]); setComposerHighlightedItemId(null);\n      } return;\n    }\n    if (item.type === "path") {',
      ],
      [
        '        onOpenPicker={() => composerAttachInputRef.current?.click()}',
        '        onBusiness={businessEnabled ? () => insertComposerTextStable("@", "cursor", {ensureLeadingBoundary:true,focus:true}) : undefined}\n        onOpenPicker={() => composerAttachInputRef.current?.click()}',
      ],
      [
        '                {composerAttachmentFileList}',
        '                {composerAttachmentFileList}\n                {businessEnabled && <References items={businessRefs} remove={item=>useComposerDraftStore.getState().setBusinessRefs(composerDraftTarget,businessRefs.filter(r=>r!==item))}/>}',
      ],
    ],
  );
  edit('components/chat/ComposerAttachmentStrip.tsx', '', [
    ['  onOpenPicker,', '  onBusiness, onOpenPicker,'],
    [
      '  readonly onOpenPicker: () => void;',
      '  readonly onBusiness?: () => void; readonly onOpenPicker: () => void;',
    ],
    ['if (onPickFolder === undefined)', 'if (!onBusiness && onPickFolder === undefined)'],
    [
      '<MenuItem onClick={onOpenPicker}>',
      '{onBusiness && <MenuItem onClick={onBusiness}>＋ 业务引用</MenuItem>}<MenuItem onClick={onOpenPicker}>',
    ],
    ['<MenuItem onClick={onPickFolder}>', '{onPickFolder && <MenuItem onClick={onPickFolder}>'],
    ['Folder…</T>\n        </MenuItem>', 'Folder…</T>\n        </MenuItem>}'],
  ]);
  edit('components/chat/composerSend.logic.ts', '', [
    [
      'before.prompt !== after.prompt ||',
      'before.businessRefs !== after.businessRefs || before.prompt !== after.prompt ||',
    ],
  ]);
  edit('components/chat/ComposerCommandMenu.tsx', '', [
    [
      'export type ComposerCommandItem =',
      'export type ComposerCommandItem = | { type: "business"; id: string; label: string; description: string; query: string; target: string; ref: {kind:string;id:string;name:string;source:string} }',
    ],
  ]);
  edit(
    'components/chat/useComposerSend.ts',
    'import { appendReferences } from "../../reference-message.mjs";',
    [
      [
        'messageText: messageTextForSend,\n    } = sendSnapshot;',
        'messageText: baseMessageText,\n    } = sendSnapshot;\n' +
          '    const selected = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.businessRefs ?? [];\n' +
          '    const messageTextForSend = appendReferences(baseMessageText, selected, selected);\n' +
          '    if(messageTextForSend===null || (selected.length && approvalFeedbackTarget!==undefined)) {setThreadError(threadIdForSend,"请先移除业务引用再回复审批"); return;}',
      ],
      [
        '    if (sendQueuesBehindSetup) {\n      setSetupQueueSendThreadKey(activeThreadKey);',
        '    if(selected.length || useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.businessRefs?.length){\n' +
          '      const resolved = await window.memoFlowReferences?.({action:"resolve",keys:selected.map(({kind,id})=>({kind,id}))}).catch(()=>null);\n' +
          '      const live=useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);\n' +
          '      if (!isCurrentRouteThread() || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) || live?.businessRefs!==selected || draftChangedDuringPreparation() || appendReferences(baseMessageText,selected,resolved)!==messageTextForSend) {\n' +
          '        sendInFlightRef.current=false; setThreadError(threadIdForSend,"业务引用或草稿已变化，请检查后重新发送"); return;\n      }\n    }\n' +
          '    if (sendQueuesBehindSetup) {\n      setSetupQueueSendThreadKey(activeThreadKey);',
      ],
      [
        'const retryComposerImages = restoreComposerDraft(composerDraftTarget, sendSnapshot);',
        'const retryComposerImages = restoreComposerDraft(composerDraftTarget, sendSnapshot);\n        if(selected.length) useComposerDraftStore.getState().setBusinessRefs(composerDraftTarget,selected);',
      ],
    ],
  );
  edit(
    'components/chat/TimelineUserMessageRow.tsx',
    'import { References } from "../../references.jsx"; import {readReferences} from "../../reference-message.mjs";',
    [
      [
        '        {/* Outside the fold so a collapsed message still has a heading to navigate to. */}',
        '        <References items={readReferences(userMessage.text)} />',
      ],
    ],
  );
  for (const file of ['references.jsx', 'reference-message.mjs'])
    files.set(path.join(src, file), readFileSync(path.join(import.meta.dirname, file), 'utf8'));
  return files;
}

export function referencePlugin(web) {
  const files = new Map(
    [...referenceOverlay(web)].map(([file, code]) => [file.replaceAll('\\', '/'), code]),
  );
  const pending = new Set(files.keys());
  return {
    name: 'memoflow-t3-references',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer || !source.startsWith('.')) return;
      const id = path.posix.join(path.posix.dirname(importer), source);
      if (files.has(id)) return id;
    },
    load(id) {
      pending.delete(id);
      return files.get(id);
    },
    generateBundle() {
      if (pending.size)
        throw new Error('T3 reference modules were not loaded: ' + [...pending].join(', '));
    },
  };
}
