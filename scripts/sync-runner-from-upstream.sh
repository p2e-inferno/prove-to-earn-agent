#!/bin/bash
# Re-extract packages/agent-runner from a P2E Inferno checkout.
# Usage: scripts/sync-runner-from-upstream.sh /path/to/p2einferno-app
# Keeps packages/agent-runner/src/client/ (client-only code). See packages/agent-runner/UPSTREAM.md.
set -euo pipefail
UPSTREAM=${1:?path to p2einferno-app checkout}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
P="$UPSTREAM/packages/agent-runner"
L="$ROOT/packages/agent-runner"
rsync -a --delete --exclude 'client/' "$P/src/" "$L/src/"
rsync -a --delete "$P/bin/" "$L/bin/"
find "$L/src" "$L/bin" -name '*.ts' -not -path '*/client/*' -print0 | xargs -0 sed -i.bak -E \
  -e 's#"@/lib/uniswap/#"@vendor/uniswap/#g' \
  -e 's#"@/lib/blockchain/shared/abi-definitions"#"@vendor/blockchain/abi-definitions"#g' \
  -e 's#"@/lib/blockchain/shared/vendor-abi"#"@vendor/blockchain/vendor-abi"#g' \
  -e 's#"@/lib/blockchain/shared/vendor-constants"#"@vendor/blockchain/vendor-constants"#g' \
  -e 's#"@/lib/blockchain/shared/vendor-types"#"@vendor/blockchain/vendor-types"#g' \
  -e 's#"@/lib/blockchain/attribution"#"@vendor/blockchain/attribution"#g' \
  -e 's#"@/lib/blockchain/config"#"@vendor/blockchain/rpc-config"#g' \
  -e 's#"@/lib/blockchain/providers/static-json-rpc-provider"#"@vendor/blockchain/static-json-rpc-provider"#g' \
  -e 's#"@/lib/vendor/math"#"@vendor/dg-vendor-math"#g' \
  -e 's#"@/lib/vendor/sell-limits"#"@vendor/dg-vendor-sell-limits"#g' \
  -e 's#"@/lib/ai/client"#"@vendor/ai-client"#g' \
  -e 's#"@/lib/ai/types"#"@vendor/ai-types"#g' \
  -e 's#"@/lib/graph/queries"#"@vendor/graph-queries"#g' \
  -e 's#"@/lib/graph/client"#"@vendor/graph-client"#g' \
  -e 's#"@/lib/wallet/tokenAddresses"#"@vendor/wallet-token-addresses"#g' \
  -e 's#"@/constants/unlock_factory_addresses"#"@vendor/unlock-factory-addresses"#g' \
  -e 's#"@/lib/utils/logger"#"@vendor/logger"#g' \
  -e 's#"@/lib/utils/with-timeout"#"@vendor/with-timeout"#g' \
  -e 's#"@/lib/rebalancing/#"@vendor/rebalancing/#g' \
  -e 's#"@/lib/attestation/core/error-codes"#"@vendor/attestation-error-codes"#g'
find "$L/src" "$L/bin" -name '*.bak' -delete
echo "Remaining host imports (must be only @/packages/*):"
grep -rhoE 'from "@/[^"]+"' "$L/src" "$L/bin" | sort | uniq -c
