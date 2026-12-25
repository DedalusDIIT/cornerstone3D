import { state } from '../state';

// ToolGroups are tracked through state; notify tool instances before removing the group.

/**
 * Given a tool group Id, destroy the toolGroup. It will also cleanup all segmentations
 * associated with that tool group too
 *
 * @param toolGroupId - The Id of the tool group to be destroyed.
 */
function destroyToolGroup(toolGroupId: string): void {
  const toolGroupIndex = state.toolGroups.findIndex(
    (tg) => tg.id === toolGroupId
  );

  if (toolGroupIndex > -1) {
    const toolGroup = state.toolGroups[toolGroupIndex];
    for (const instance of Object.values(toolGroup.getToolInstances())) {
      if (
        instance &&
        typeof instance === 'object' &&
        'onToolGroupDestroyed' in instance &&
        typeof instance.onToolGroupDestroyed === 'function'
      ) {
        instance.onToolGroupDestroyed();
      }
    }
    state.toolGroups.splice(toolGroupIndex, 1);
  }
}

export default destroyToolGroup;
