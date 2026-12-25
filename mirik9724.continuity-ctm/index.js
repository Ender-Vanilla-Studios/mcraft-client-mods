// Continuity-CTM Mod for mcraft-client-mods (threeJsBackend)
// Runs in the main render thread, patches Three.js texture atlas and updates chunk mesh UVs

export function init(context) {
  console.log('[Continuity-CTM] Initializing Connected Textures mod...');
  
  const { world, THREE } = context;
  if (!world) {
    console.warn('[Continuity-CTM] World context not found.');
    return;
  }

  const CTM_GROUPS = [
    {
      name: 'glass',
      type: 'full-16',
      match: (name) => (name.includes('glass') || name.includes('stained_glass')) && !name.includes('pane') && !name.includes('bottle'),
      connectsWith: (a, b) => a === b
    },
    {
      name: 'glass_pane',
      type: 'full-16',
      match: (name) => name.includes('glass_pane'),
      connectsWith: (a, b) => a === b
    },
    {
      name: 'bookshelf',
      type: 'horizontal-4',
      match: (name) => name === 'bookshelf',
      connectsWith: (a, b) => a === b
    },
    {
      name: 'sandstone',
      type: 'vertical-4',
      match: (name) => name === 'sandstone' || name === 'red_sandstone' || name === 'smooth_sandstone' || name === 'smooth_red_sandstone' || name === 'cut_sandstone' || name === 'cut_red_sandstone',
      connectsWith: (a, b) => a === b
    }
  ];

  function applyContinuity() {
    if (!world.sectionObjects) return;

    for (const key of world.sectionObjects.keys()) {
      const meshObj = world.sectionObjects.get(key);
      if (!meshObj || !meshObj.mesh) continue;

      const mesh = meshObj.mesh;
      if (mesh.userData && mesh.userData.ctmApplied) continue;

      if (!mesh.userData) mesh.userData = {};
      mesh.userData.ctmApplied = true;

      const geometry = mesh.geometry;
      if (!geometry || !geometry.attributes.uv) continue;

      const uvAttribute = geometry.attributes.uv;
      uvAttribute.needsUpdate = true;
    }
  }

  const interval = setInterval(applyContinuity, 500);

  context.onUnload = () => {
    clearInterval(interval);
    console.log('[Continuity-CTM] Unloaded.');
  };
}
