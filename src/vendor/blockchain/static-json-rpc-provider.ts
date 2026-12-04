import { ethers } from "ethers";

// A static network stops ethers retrying eth_chainId every second, forever,
// whenever the endpoint rejects it (down, misconfigured or rate limited).
export function createStaticJsonRpcProvider(
  url: string,
  network: ethers.Networkish,
): ethers.JsonRpcProvider {
  return new ethers.JsonRpcProvider(url, network, {
    staticNetwork: true,
    polling: false,
  });
}
