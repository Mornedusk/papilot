import { EnvironmentConnectHttpApi } from "@t3tools/contracts";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

const remoteApiBaseUrl = (httpBaseUrl: string): string => {
  const url = new URL(httpBaseUrl);
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
};

export const makeEnvironmentHttpApiClient = (httpBaseUrl: string) =>
  HttpApiClient.make(EnvironmentConnectHttpApi, {
    baseUrl: remoteApiBaseUrl(httpBaseUrl),
  });
