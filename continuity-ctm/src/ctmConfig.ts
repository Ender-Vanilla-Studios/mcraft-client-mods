export interface CTMGroup {
  name: string;
  type: 'full-16' | 'horizontal-4' | 'vertical-4';
  match: (blockName: string) => boolean;
  connectsWith: (blockNameA: string, blockNameB: string) => boolean;
}

export const CTM_GROUPS: CTMGroup[] = [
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

export function getCTMGroup(blockName: string): CTMGroup | undefined {
  for (const group of CTM_GROUPS) {
    if (group.match(blockName)) return group;
  }
  return undefined;
}
