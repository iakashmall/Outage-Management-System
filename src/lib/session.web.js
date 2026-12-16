// src/lib/session.web.js
// Web build of ./session: the keycloak-js login in ./webAuth.
export { isAuthenticated, myCrewId, currentUsername, logout, freshAuthHeader } from "./webAuth";
// Web build: nothing to do (see endSession in ./auth for the phone).
export function endSession() {}
