// src/lib/liveMessages.js
// Real-time "a message was posted" signal from the OMS backend. The backend
// bridges every domain event to socket.io (backend/src/index.js), and the
// dashboard already listens on the same topic. The event is only a nudge:
// the app re-reads its messages through the signed-in REST API, so what the
// crew sees is still exactly what GET /mobile/crews/:id/messages allows.
// The poll in NativeApp stays as the fallback: every 15 s while the socket
// is down, once a minute while it is up.
import { Platform } from "react-native";
import { io } from "socket.io-client";
import { apiBase } from "./server";
import { getFreshAccessToken } from "./auth";

const MESSAGE_TOPIC = "oms.message.posted";

// Calls onChange() when any message is posted, and when the socket
// (re)connects, since messages may have arrived while it was down.
// onConnection(true | false) follows the socket going up and down.
// Returns a function that closes the socket.
export function watchMessages(onChange, onConnection = () => {}) {
  // On web the page is served by Vite, which only proxies /api.
  if (Platform.OS === "web") return () => {};
  // The server refuses a connection without a valid Keycloak token ("unauthorized"); auth is a function so
  // every (re)connect sends a fresh one. A refused connection is not retried by Socket.IO itself: try again
  // in 15 s (the poll keeps messages coming meanwhile).
  let closed = false;
  const socket = io(apiBase().replace(/\/api$/, ""), {
    transports: ["websocket"],
    reconnectionDelayMax: 10000,
    auth: (cb) => { getFreshAccessToken().then((token) => cb({ token }), () => cb({ token: null })); },
  });
  socket.on("connect_error", (err) => {
    if (err.message === "unauthorized") setTimeout(() => { if (!closed) socket.connect(); }, 15000);
  });
  socket.on(MESSAGE_TOPIC, () => onChange());
  socket.on("connect", () => {
    onConnection(true);
    onChange();
  });
  socket.on("disconnect", () => onConnection(false));
  return () => { closed = true; socket.disconnect(); };
}
