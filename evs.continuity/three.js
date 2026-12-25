//@ts-check
// Continuity-CTM Mod for minecraft-web-client (threeJsBackend)
// Detailed inspection of world.sectionObjects and resourcesManager.

export const worldReady = (world) => {
  console.log('[Continuity-CTM] worldReady hook triggered');
  if (!world) return;

  try {
    const so = typeof world.sectionObjects === 'function' ? world.sectionObjects() : world.sectionObjects;
    console.log('[Continuity-CTM] sectionObjects value:', so);
    if (so) {
      if (so instanceof Map) {
        console.log('[Continuity-CTM] sectionObjects is Map, size:', so.size);
      } else {
        console.log('[Continuity-CTM] sectionObjects keys:', Object.keys(so));
      }
    }
  } catch (e) {
    console.error('[Continuity-CTM] sectionObjects inspect error:', e);
  }

  // Also inspect resourcesManager for atlas / textures
  try {
    if (world.resourcesManager) {
      const rm = world.resourcesManager;
      console.log('[Continuity-CTM] resourcesManager keys:', Object.keys(rm));
    }
  } catch (e) {
    console.error('[Continuity-CTM] resourcesManager inspect error:', e);
  }
};

export const init = (context) => {
  if (context && context.world) {
    worldReady(context.world);
  } else if (globalThis.world) {
    worldReady(globalThis.world);
  }
};
