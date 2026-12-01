import { spyOn } from "bun:test";
import * as appIdentity from "../src/github/app-identity";

// Tests never reach Vercel Connect. Fake check runs name this App id as
// their publisher (`fixtureAppId`).
export const fixtureAppId = 101;
spyOn(appIdentity, "reviewAppId").mockResolvedValue(fixtureAppId);
