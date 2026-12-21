import {test} from "node:test";
import assert from "node:assert/strict";
import * as fixture from "./fixtures.mjs";
test("checks the application entry even when the web bootstrap matches",()=>{
 const html='<script src="/assets/web-A.js"></script><script src="/assets/index-B.js"></script><link rel="stylesheet" href="/assets/index-C.css">';
 const expected=["assets/web-A.js","assets/index-B.js","assets/index-C.css"];
 assert.deepEqual(fixture.candidateAssets(html),expected);
 assert.throws(()=>fixture.verifyAssets(expected,["assets/web-A.js","assets/index-old.js","assets/index-C.css"]),/mismatch/);
 fixture.verifyAssets(expected,[...expected].reverse());
 assert.throws(()=>fixture.candidateAssets(""),/entry/);
});

test("requires the native bridge, a visible focused window and the isolated daemon port", () => {
  const ok = { native: true, visible: true, focused: true, port: 41234 };
  fixture.verifyNativeState(ok, 41234);
  for (const change of [{native:false},{visible:false},{focused:false},{port:41235}])
    assert.throws(() => fixture.verifyNativeState({...ok,...change},41234));
});
