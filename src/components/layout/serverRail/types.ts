import type * as React from 'react';
import type { Guild, ServerFolder, ServerLayout } from '../../../lib/types';

export type RailMenuState = { x: number; y: number } & (
  | { kind: 'guild'; id: string }
  | { kind: 'folder'; id: string }
);

export type RailItemHandlers = {
  onDragStart: (event: React.DragEvent) => void;
  onDragEnd: () => void;
  onDragOver: (event: React.DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (event: React.DragEvent) => void;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  onContextMenu: (event: React.MouseEvent) => void;
  onPointerDown: (event: React.PointerEvent) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onPointerMove: () => void;
};

export type GuildIconProps = {
  guildId: string;
  guilds: Map<string, Guild>;
  active: boolean;
  voiceChannelId: string | null;
  dropActive: boolean;
  handlers: RailItemHandlers;
};

export type FolderButtonProps = {
  folder: ServerFolder;
  guilds: Map<string, Guild>;
  open: boolean;
  dropActive: boolean;
  handlers: RailItemHandlers;
};

export type RailSlotProps = {
  slotIndex: number;
  visible: boolean;
  active: boolean;
  onOver: () => void;
  onLeave: () => void;
  onDrop: (event: React.DragEvent) => void;
};

export type FolderPopupProps = {
  folder: ServerFolder;
  guildMap: Map<string, Guild>;
  left: number;
  top: number;
  popupRef: { current: HTMLDivElement | null };
  nameInputRef: { current: HTMLInputElement | null };
  selectName?: boolean;
  onClose: () => void;
  onRename: (name: string) => void;
  onColor: (color: string) => void;
  onDelete: () => void;
  onDragStart: (event: React.DragEvent, guildId: string) => void;
  onDragEnd: () => void;
  onDropOnGuild: (event: React.DragEvent, targetId: string) => void;
};

export type RailMenuHandlers = {
  onClose: () => void;
  onEditFolder: (folderId: string, focusName?: boolean) => void;
};

export type RailMenuProps = {
  menu: RailMenuState;
  layout: ServerLayout;
  guilds: Guild[];
  guildMap: Map<string, Guild>;
} & RailMenuHandlers;
