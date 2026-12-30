/**
 * Pure reconciliation helpers for Dovet live stream reconnects, composer picker tabs,
 * and stage modal dismissal (`dovetReconcile.ts`).
 * Author: Tanner
 */
import type { DovetChannelRecord, DovetMessageItem } from '@osmat/protocol';

export function shouldResyncOnDovetWsConnect(
  wasDisconnected: boolean,
  mode: 'ws' | 'poll',
): boolean {
  return wasDisconnected && mode === 'ws';
}

export function getDovetResyncRooms(activeRoom: string): string[] {
  return activeRoom === 'osmat' ? ['osmat'] : ['osmat', activeRoom];
}

export function createDovetLiveResyncController(
  getActiveRoom: () => string,
  refreshChannels: () => unknown,
  refreshRoom: (room: string, opts: { silent: boolean }) => unknown,
) {
  let needsReconnectResync = false;
  return {
    resyncNow() {
      void refreshChannels();
      for (const room of getDovetResyncRooms(getActiveRoom())) {
        void refreshRoom(room, { silent: true });
      }
    },
    markDisconnected() {
      needsReconnectResync = true;
    },
    onConnected(mode: 'ws' | 'poll'): { streamState: 'live' | 'poll'; shouldResync: boolean } {
      const shouldResync = shouldResyncOnDovetWsConnect(needsReconnectResync, mode);
      needsReconnectResync = false;
      return { streamState: mode === 'ws' ? 'live' : 'poll', shouldResync };
    },
  };
}

export function reconcileDovetPickerRoom(
  currentRoom: string,
  availableRoomIds: readonly string[],
): string {
  if (availableRoomIds.includes(currentRoom)) return currentRoom;
  if (availableRoomIds.includes('osmat')) return 'osmat';
  return availableRoomIds[0] ?? 'osmat';
}

export function reconcileDovetMessageModal(
  current: DovetMessageItem | null,
  rawMessages: readonly DovetMessageItem[],
  activeRoom: string,
  revisionChanged: boolean,
): DovetMessageItem | null {
  if (!current || revisionChanged || current.room !== activeRoom) return null;
  return rawMessages.some((item) => item.id === current.id && item.room === current.room) ? current : null;
}

export function reconcileDovetDeleteRoomModal(
  currentRoom: string | null,
  channels: readonly DovetChannelRecord[],
  revisionChanged: boolean,
): string | null {
  if (currentRoom === null || revisionChanged) return null;
  return channels.some((ch) => ch.room === currentRoom && !ch.builtin) ? currentRoom : null;
}
