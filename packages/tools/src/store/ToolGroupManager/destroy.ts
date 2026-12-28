// `BaseManager` or IManager interface for duplicate API between ToolGroup/Synchronizer?
import { state } from '../state';
import destroyToolGroup from './destroyToolGroup';

// Destroy each ToolGroup before clearing state so its tool instances can clean up.

/**
 * Destroy all tool groups
 */
function destroy(): void {
  const toolGroups = [...state.toolGroups];

  for (const toolGroup of toolGroups) {
    destroyToolGroup(toolGroup.id);
  }

  state.toolGroups = [];
}

export default destroy;
