import { api, el, state } from './api.js';
import { applyViewportTransform, initCanvasEngine, recentreCanvas, syncWires } from './canvas.js';
import {
  bindDrawerEvents,
  closeAllDrawers,
  closeFolderMemoryModal,
  configureDrawers,
  populateSettingsForm,
  refreshChatList,
  refreshLocalModels,
  refreshMcp,
  refreshSkills,
  refreshWorkspaceTree,
} from './drawers.js';
import { createEmptyGraph } from './graph.js';
import {
  applySwarmSandboxFromNode,
  bindHudEvents,
  organiseCurrentCanvas,
  refreshLlamaStatus,
  renderSwarmBoardPanel,
  renderTopbarStatus,
  saveCurrentGraph,
  toggleSwarmBoard,
  updateActiveModelLabels,
  updateBranchIndicator,
  updateControlsSummary,
  updateMultiSelectBar,
  updateOrganiseControls,
} from './hud.js';
import { closeFullscreenArtifact, configureNodes, renderCanvasNodes } from './nodes.js';

function loadCanvasIntoView() {
  state.selectedNodeIds.clear();
  state.activeSwarmPromptId = null;
  renderCanvasNodes();
  applyViewportTransform();
  updateBranchIndicator();
  updateMultiSelectBar();
  updateOrganiseControls();
  renderSwarmBoardPanel();
  if (Object.keys(state.graph?.nodes || {}).length > 0) {
    requestAnimationFrame(() => recentreCanvas());
  }
}

async function init() {
  state.settings = await api('/api/settings');

  configureNodes({
    onSelectionChanged: updateBranchIndicator,
    onGraphChanged: () => {
      updateBranchIndicator();
      renderSwarmBoardPanel();
    },
    onPersistGraph: (opts) => saveCurrentGraph(opts),
    onNodeLayoutChanged: () => organiseCurrentCanvas({ isAuto: true, persist: false }),
    onMultiSelectChanged: updateMultiSelectBar,
    onToggleSwarmBoard: (promptNodeId) => toggleSwarmBoard(promptNodeId),
    onApplySwarmSandbox: (reasoningNodeId) => applySwarmSandboxFromNode(reasoningNodeId),
  });

  configureDrawers({
    onCanvasLoaded: loadCanvasIntoView,
    onGraphMetaChanged: updateBranchIndicator,
    onControlsChanged: () => {
      updateControlsSummary();
      updateActiveModelLabels();
      updateOrganiseControls();
    },
    onRefreshLlamaStatus: refreshLlamaStatus,
    onOrganiseRequested: () => organiseCurrentCanvas({ persist: true, recentre: true }),
    onWiresRefresh: () => syncWires(),
    onProcessingChanged: () => renderTopbarStatus(),
  });

  initCanvasEngine({
    persistCallback: () => {
      if (Object.keys(state.graph?.nodes || {}).length > 0) {
        return saveCurrentGraph({ refreshList: false });
      }
      return Promise.resolve();
    },
  });

  bindDrawerEvents();
  bindHudEvents();

  el('popover-new-canvas-btn').onclick = () => {
    el('composer-controls-menu').hidden = true;
    state.graph = createEmptyGraph({
      folderId: state.graph?.folderId || null,
      model: el('model-select')?.value || state.settings?.defaultModel || '',
    });
    state.compactUndo = null;
    state.layoutUndo = null;
    loadCanvasIntoView();
  };

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      organiseCurrentCanvas({ persist: true, recentre: true });
      return;
    }
    if (e.key === 'Escape') {
      el('composer-controls-menu').hidden = true;
      el('slash-menu').hidden = true;
      const capNotice = el('capability-notice');
      if (capNotice) capNotice.hidden = true;
      closeAllDrawers();
      closeFolderMemoryModal();
      closeFullscreenArtifact();
    }
  });

  populateSettingsForm(state.settings);

  try {
    const results = await Promise.allSettled([
      refreshLlamaStatus(),
      refreshChatList(),
      refreshSkills(),
      refreshMcp(),
      refreshWorkspaceTree(),
      refreshLocalModels(),
    ]);
    for (const r of results) {
      if (r.status === 'rejected') {
        console.warn('Startup refresh failed:', r.reason);
      }
    }
  } catch (err) {
    console.warn('Startup refresh error:', err);
  }

  state.graph = createEmptyGraph({
    model: el('model-select')?.value || state.settings?.defaultModel || '',
  });
  loadCanvasIntoView();

  setInterval(refreshLlamaStatus, 8000);
}

init();
