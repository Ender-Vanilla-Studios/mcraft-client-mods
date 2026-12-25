//@ts-check
// Continuity-CTM Mod for minecraft-web-client (threeJsBackend)
// Inspecting sourceBlocksAtlases in resourcesManager to patch atlas textures directly.

export const worldReady = (world) => {
  console.log('[Continuity-CTM] worldReady hook triggered');
  if (!world || !world.resourcesManager) return;

  const rm = world.resourcesManager;
  try {
    console.log('[Continuity-CTM] sourceBlocksAtlases:', rm.sourceBlocksAtlases);
    if (rm.sourceBlocksAtlases) {
      for (const [k, v] of Object.entries(rm.sourceBlocksAtlases)) {
        console.log('[Continuity-CTM] atlas key:', k, v);
      }
    }
  } catch (e) {
    console.error('[Continuity-CTM] sourceBlocksAtlases inspect error:', e);
  }
};

export const init = (context) => {
  if (context && context.world) {
    worldReady(context.world);
  } else if (globalThis.world) {
    worldReady(globalThis.world);
  }
};
