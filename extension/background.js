"use strict";

async function registerChats() {
  // The MV3 background page can restart while its space still exists.
  const existing = await messenger.spaces.query({ name: "chats", isSelfOwned: true });
  if (existing.length) return;
  await messenger.spaces.create(
    "chats",
    { url: messenger.runtime.getURL("chats.html"), linkHandler: "strict" },
    { title: "Чаты", defaultIcons: "icons/chats.svg" }
  );
}

registerChats().catch(error => console.error("Не удалось добавить вкладку «Чаты»", error));
