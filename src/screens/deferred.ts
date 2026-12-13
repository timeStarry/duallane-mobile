import { lazy } from "react";

export const ChatRoomScreen = lazy(() => import("./ChatRoomScreen").then((m) => ({ default: m.ChatRoomScreen })));
export const ContactsTab = lazy(() => import("./ContactsTab").then((m) => ({ default: m.ContactsTab })));
export const CreateAndForwardSheets = lazy(() => import("./CreateAndForwardSheets").then((m) => ({ default: m.CreateAndForwardSheets })));
export const DirectTab = lazy(() => import("./DirectTab").then((m) => ({ default: m.DirectTab })));
export const MeTab = lazy(() => import("./MeTab").then((m) => ({ default: m.MeTab })));
export const SearchScreen = lazy(() => import("./SearchScreen").then((m) => ({ default: m.SearchScreen })));
export const StickerAndBotSheets = lazy(() => import("./StickerAndBotSheets").then((m) => ({ default: m.StickerAndBotSheets })));
export const ThreadAndDetailSheets = lazy(() => import("./ThreadAndDetailSheets").then((m) => ({ default: m.ThreadAndDetailSheets })));
export const MemberProfileSheet = lazy(() => import("../components/MemberProfileSheet").then((m) => ({ default: m.MemberProfileSheet })));
export const MediaLightbox = lazy(() => import("../components/MediaLightbox").then((m) => ({ default: m.MediaLightbox })));
export const ExternalLinkGuardSheet = lazy(() => import("../shared/markdown").then((m) => ({ default: m.ExternalLinkGuardSheet })));
