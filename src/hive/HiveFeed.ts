// HiveFeed — read-only live connection to the Hive blockchain (no auth, no signing).
// Polls the head block every ~3s and parses its real operations into a BlockInfo the
// game turns into events. This is the first genuine on-chain tie: the world is driven
// by what's actually happening on Hive right now.

const NODES = [
  "https://api.hive.blog",
  "https://api.deathwing.me",
  "https://api.openhive.network",
  "https://techcoderx.com",
];

export interface BlockInfo {
  num: number;
  witness: string;   // the account that produced this block
  opCount: number;
  transfers: number;
  posts: number;
  votes: number;
  customJsons: number;
  topTransfer?: { amount: number; symbol: string; from: string; trx: string }; // from and trx: "" when not usable
}

export class HiveFeed {
  blockNum = 0;
  ok = false;
  onBlock?: (info: BlockInfo) => void;

  private nodeIdx = 0;
  private lastFetched = 0;
  // Every block fetched since the engine last looked, oldest first. A queue, not one slot: while a run
  // is paused (or its tab is in the background) nobody drains it, and a single slot silently dropped
  // every block but the newest, so the run report undercounted the chain it showed.
  private queue: BlockInfo[] = [];
  private static readonly QUEUE_MAX = 200; // about 10 minutes of blocks; past that the oldest go
  private timer: number | null = null;
  private busy = false;

  start() {
    if (this.timer !== null) return;
    void this.tick();
    this.timer = window.setInterval(() => void this.tick(), 3000);
  }

  stop() {
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null; }
  }

  /** Every block seen since the last call, oldest first; each is returned once. */
  takeNewBlocks(): BlockInfo[] {
    const q = this.queue;
    this.queue = [];
    return q;
  }

  /** The newest block seen since the last call, once, then null until the next new block. */
  pollNewBlock(): BlockInfo | null {
    return this.takeNewBlocks().at(-1) ?? null;
  }

  private async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const gp = await this.rpc("condenser_api.get_dynamic_global_properties", []);
      // A node may answer with a string, a fraction, 1e308 or nothing. An unusable answer counts as a failure,
      // so the next poll asks the next node.
      const head = Math.floor(Number(gp?.head_block_number));
      if (!Number.isSafeInteger(head) || head <= 0) throw new Error("no usable head block");
      if (head > this.lastFetched) {
        const blk = await this.rpc("block_api.get_block", { block_num: head });
        // A head the node can't show is not believed: it would hide every real block after it.
        if (!blk?.block) throw new Error(`block ${head} is missing`);
        const info = this.parse(head, blk?.block);
        this.blockNum = head;
        this.lastFetched = head;
        this.queue.push(info);
        if (this.queue.length > HiveFeed.QUEUE_MAX) this.queue.splice(0, this.queue.length - HiveFeed.QUEUE_MAX);
        this.onBlock?.(info);
      }
      this.ok = true;
    } catch {
      this.ok = false;
      this.nodeIdx = (this.nodeIdx + 1) % NODES.length; // rotate on failure
    } finally {
      this.busy = false;
    }
  }

  private parse(num: number, block: any): BlockInfo {
    const witness = accountName(block?.witness);
    const info: BlockInfo = { num, witness, opCount: 0, transfers: 0, posts: 0, votes: 0, customJsons: 0 };
    const txs = block?.transactions ?? [];
    for (const [i, tx] of txs.entries()) {
      for (const rawOp of tx.operations ?? []) {
        const { type, value } = normalizeOp(rawOp);
        info.opCount++;
        if (type === "transfer") {
          info.transfers++;
          const a = parseAsset(value.amount);
          if (!info.topTransfer || a.amount > info.topTransfer.amount) {
            const id = block.transaction_ids?.[i];
            info.topTransfer = { amount: a.amount, symbol: a.symbol, from: accountName(value.from), trx: /^[0-9a-f]{40}$/.test(id) ? id : "" };
          }
        } else if (type === "comment") {
          if (value.parent_author === "" || value.parent_author == null) info.posts++;
        } else if (type === "vote") info.votes++;
        else if (type === "custom_json") info.customJsons++;
      }
    }
    return info;
  }

  private async rpc(method: string, params: unknown): Promise<any> {
    const node = NODES[this.nodeIdx];
    const res = await fetch(node, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
    });
    const j = await res.json();
    return j.result;
  }
}

// a Hive account name is at most 16 characters: anything else is not shown
const accountName = (v: unknown) => (typeof v === "string" && /^[a-z0-9.-]{3,16}$/.test(v) ? v : "");

// handle both appbase ({type:"transfer_operation", value:{...}}) and legacy ([ "transfer", {...} ])
function normalizeOp(op: any): { type: string; value: any } {
  if (Array.isArray(op)) return { type: op[0], value: op[1] };
  const t = String(op.type ?? "").replace(/_operation$/, "");
  return { type: t, value: op.value ?? {} };
}

// More than all the HIVE there is. A broken node can send any number, and the report prints it.
const AMOUNT_MAX = 1e12;
const sane = (n: number) => (n >= 0 && n <= AMOUNT_MAX ? n : 0); // NaN fails both, so it is 0 too

function parseAsset(a: any): { amount: number; symbol: string } {
  if (typeof a === "string") {
    const [v, s] = a.split(" ");
    return { amount: sane(parseFloat(v)), symbol: s ?? "?" };
  }
  if (a && a.amount !== undefined) {
    const amount = Number(a.amount) / Math.pow(10, a.precision ?? 3);
    const symbol = a.nai === "@@000000013" ? "HBD" : a.nai === "@@000000021" ? "HIVE" : "?";
    return { amount: sane(amount), symbol };
  }
  return { amount: 0, symbol: "?" };
}
