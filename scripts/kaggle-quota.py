#!/usr/bin/env python3
"""Print the weekly Kaggle GPU/TPU accelerator quota as ONE JSON line, for `pools.kaggleCommand`.

Output: {"gpu": {"usedHours": n, "totalHours": n}, "tpu": {...}, "quotaRefreshTime": "ISO"}
Nothing else is printed: no user name, no key, no token. Credentials are read by the official `kaggle`
package itself (~/.kaggle/kaggle.json or KAGGLE_* variables); keyflip never opens them.
Exit code 1 and one short reason on stderr when the quota cannot be read.
"""
import json
import sys
from datetime import timezone


def hours(td):
    return round(td.total_seconds() / 3600, 4)


def main():
    try:
        from kaggle.api.kaggle_api_extended import KaggleApi

        api = KaggleApi()
        api.authenticate()
        try:
            from kagglesdk.kernels.types.kernels_api_service import ApiGetAcceleratorQuotaStatisticsRequest
        except ImportError:  # layout differs between kagglesdk versions
            from kagglesdk.kernels.types.kernels_api_service import (  # type: ignore
                ApiGetAcceleratorQuotaStatisticsRequest,
            )
        with api.build_kaggle_client() as kaggle:
            res = kaggle.kernels.kernels_api_client.get_accelerator_quota_statistics(
                ApiGetAcceleratorQuotaStatisticsRequest()
            )
    except Exception as e:  # the message of a failed login can carry a name: print the class only
        sys.stderr.write("kaggle quota unavailable: " + type(e).__name__ + "\n")
        return 1
    out = {}
    for key, q in (("gpu", res.gpu_quota), ("tpu", res.tpu_quota)):
        if q is not None:
            out[key] = {"usedHours": hours(q.time_used), "totalHours": hours(q.total_time_allowed)}
    t = res.quota_refresh_time
    if t is not None:
        if t.utcoffset() is None:
            t = t.replace(tzinfo=timezone.utc)  # the SDK returns UTC without a zone
        out["quotaRefreshTime"] = t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    sys.stdout.write(json.dumps(out) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
