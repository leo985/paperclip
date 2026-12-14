import { useQuery } from "@tanstack/react-query";

export function useSeatClientRelease(active = true) {
  return useQuery({
    queryKey: ["dsp7-bridge-release"],
    queryFn: async () => {
      const response = await fetch("/dsp7-bridge-manifest.json", { cache: "no-store" });
      if (!response.ok) throw new Error("无法读取最新客户端版本");
      const value: unknown = await response.json();
      if (!value || typeof value !== "object" || !("sha256" in value) || typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.sha256)) throw new Error("客户端版本信息无效");
      return value.sha256;
    },
    staleTime: 60000,
    enabled: active,
    refetchInterval: active ? 60000 : false,
  });
}
