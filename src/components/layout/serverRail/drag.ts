import type * as React from 'react';

export type DragPayload = { kind: 'guild'; id: string } | { kind: 'folder'; id: string };

export const RAIL_DRAG_TYPE = 'application/x-cove-rail';

export function readDragPayload(event: React.DragEvent): DragPayload | null {
  try {
    const raw = event.dataTransfer.getData(RAIL_DRAG_TYPE);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<DragPayload>;
    if ((value.kind === 'guild' || value.kind === 'folder') && typeof value.id === 'string') {
      return { kind: value.kind, id: value.id } as DragPayload;
    }
  } catch {
    /* a drag from another app has no rail payload */
  }
  return null;
}

export function beginDrag(event: React.DragEvent, payload: DragPayload) {
  event.dataTransfer.effectAllowed = 'move';
  try {
    event.dataTransfer.setData(RAIL_DRAG_TYPE, JSON.stringify(payload));
    event.dataTransfer.setData('text/plain', payload.id);
  } catch {
    /* some WebViews do not allow custom drag data */
  }
}
