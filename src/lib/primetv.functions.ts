import { createServerFn } from "@tanstack/react-start";
import { getPrimeTvChannels } from "./primetv-api.server";

export const getPrimeTvDirectory = createServerFn({ method: "GET" }).handler(async () => getPrimeTvChannels());
