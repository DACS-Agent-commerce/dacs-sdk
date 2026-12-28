# A purchase of the released client

`released-purchase.json.br` is what the released client 0.1.0-alpha.2 saved for one purchase over the kit's own node and seller. It is
Brotli-compressed JSON, with the kit's fixed test keys and no real address or host. `released-purchase.mjs` puts it into the files of a
kit world.

| Member | What it holds |
|---|---|
| `release`, `demosdk` | the client that wrote the rows, and the Demos SDK version it signed with (`null` when a stand-in took its place) |
| `states` | every row of the purchase database and of the wallet journal at `awaiting approval`, `handed out` and `paid` |
| `purchase`, `chain` | the purchase's IDs and handoff token, and the transactions on the kit's node |
| `seller` | the files of the kit's seller host after it answered the payment report, and the records it checked both parties with |

No row is written or changed by hand. To make the file again, unpack the three released packages, each into a directory of its own, and
run the maker from the repository root with the installed development packages:

```sh
tar -xzf kynesyslabs-dacs-0.1.0-alpha.2.tgz -C DIR/dacs
tar -xzf kynesyslabs-dacs-client-0.1.0-alpha.2.tgz -C DIR/dacs-client
tar -xzf kynesyslabs-dacs-node-0.1.0-alpha.2.tgz -C DIR/dacs-node
node --experimental-vm-modules --experimental-test-module-mocks test/kit-client/released-purchase-maker.mjs DIR/dacs/package DIR/dacs-client/package DIR/dacs-node/package
```

The buyer side then runs the released client and core, and the seller side this checkout's. The maker's node answers `getTxByHash` with the
signed `reference_block` inside the content, the form the released client reads. IDs, job and session keys are new in each run, so the
file differs each time.
