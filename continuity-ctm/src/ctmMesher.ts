import { CTMGroup, getCTMGroup } from './ctmConfig';

export class CTMMesher {
  static computeBitmask(
    blocks: Uint8Array | number[],
    x: number,
    y: number,
    z: number,
    face: number,
    stateId: number,
    getBlockName: (id: number) => string
  ): number {
    const blockName = getBlockName(stateId);
    const group = getCTMGroup(blockName);
    if (!group) return 0;

    let mask = 0;
    const isSame = (nx: number, ny: number, nz: number) => {
      if (nx < 0 || nx >= 16 || ny < 0 || ny >= 16 || nz < 0 || nz >= 16) return false;
      const nIdx = (ny * 16 + nz) * 16 + nx;
      const nStateId = blocks[nIdx];
      if (nStateId === 0) return false;
      const nName = getBlockName(nStateId);
      return group.connectsWith(blockName, nName);
    };

    if (group.type === 'full-16') {
      let up = false, down = false, left = false, right = false;
      if (face === 0 || face === 1) {
        up = isSame(x, y, z - 1);
        down = isSame(x, y, z + 1);
        left = isSame(x - 1, y, z);
        right = isSame(x + 1, y, z);
      } else if (face === 2 || face === 3) {
        up = isSame(x, y + 1, z);
        down = isSame(x, y - 1, z);
        left = face === 2 ? isSame(x + 1, y, z) : isSame(x - 1, y, z);
        right = face === 2 ? isSame(x - 1, y, z) : isSame(x + 1, y, z);
      } else {
        up = isSame(x, y + 1, z);
        down = isSame(x, y - 1, z);
        left = face === 4 ? isSame(x, y, z - 1) : isSame(x, y, z + 1);
        right = face === 4 ? isSame(x, y, z + 1) : isSame(x, y, z - 1);
      }
      if (up) mask |= 1;
      if (down) mask |= 2;
      if (left) mask |= 4;
      if (right) mask |= 8;
    } else if (group.type === 'horizontal-4') {
      if (face >= 2) {
        const leftMatch = face === 2 ? isSame(x + 1, y, z) : isSame(x - 1, y, z);
        const rightMatch = face === 2 ? isSame(x - 1, y, z) : isSame(x + 1, y, z);
        if (leftMatch) mask |= 1;
        if (rightMatch) mask |= 2;
      }
    } else if (group.type === 'vertical-4') {
      const topMatch = isSame(x, y + 1, z);
      const bottomMatch = isSame(x, y - 1, z);
      if (topMatch) mask |= 1;
      if (bottomMatch) mask |= 2;
    }
    return mask;
  }
}
