import { useCallback } from "react";
import type {
  PluginClientContext,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { RunroomRooms } from "./client/rooms";

function RunroomSidebarItem({
  openScreen,
  currentScreen,
}: PluginSidebarItemProps) {
  const open = useCallback(() => {
    openScreen({ screenId: "rooms", params: { open: String(Date.now()) } });
  }, [openScreen]);
  return (
    <SidebarRow
      icon="Plug"
      active={currentScreen?.screenId === "rooms"}
      onPress={open}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addScreen({
    id: "rooms",
    title: "Runroom rooms",
    Component: RunroomRooms,
  });
  const removeSidebar = client.addSidebarHeaderItem({
    id: "rooms",
    title: "Attach Runroom rooms",
    Component: RunroomSidebarItem,
  });
  const removeCommand = client.addCommandCenterItem({
    id: "attach-rooms",
    title: "Attach Runroom rooms",
    icon: "Plug",
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "rooms", params: { open: String(Date.now()) } });
    },
  });
  return () => {
    removeCommand();
    removeSidebar();
    removeScreen();
  };
}
