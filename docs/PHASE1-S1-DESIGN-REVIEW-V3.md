# Phase 1 · S1 设计审查（第四轮 / V3）

> 对象：`dsh-memory-recall` v0.2 `S1 · SQLite WAL 一致性快照`
> 基线：branch `v0.2-dev` @ `a7c2a7509e3328a6c08914596534fb531409df36`
> 前序：`docs/PHASE1-S1-DESIGN-REVIEW.md`（V1）、`docs/PHASE1-S1-DESIGN-REVIEW-V2.md`（V2）、`docs/PHASE1-S1-EXPERIMENT-REPORT.md`（实验）
> 本轮性质：**只读设计修订**。不编码、不建库、不连库、不 checkpoint、不提交、不推送。
> 日期：2026-11-27

---

## 0. 结论

### 0.1 判定：**CONDITIONAL PASS**

理由三条：

1. 本轮核心问题（salt 方向）**确认为实质错误**，已按源码重写判定逻辑与伪代码，但修订后的表需要重新审核后才能作为实现依据；
2. D9′（产品语义）已给出可实现规格，但 `maxAge` 必须人工裁决，未裁决前 S1 无法定义"成功"；
3. 跨平台结论仍未验证，Windows 结果不得外推到 Linux。

### 0.2 你指出的错误：确认，且比"方向写反"更严重

V2 §4.5 的判定表与同一节的文字**自相矛盾**：

| 位置 | 原文 | 方向 |
|---|---|---|
| 表格第 3 行 | `H_a.salt1 > H_b.salt1` 且差值 ≤ 64 → `advanced` | **反的** |
| 表格第 4 行 | `H_a.salt1 < H_b.salt1`（回退）→ `suspect` | **反的** |
| 同节正文 | "若 copy-after 的 salt1 < copy-before 的 salt1，则是不同文件" | 对的 |

正文的语义是对的（`H_b < H_a` 才是回退），但表格把 `H_a`/`H_b` 的比较方向写反了，且**伪代码块直接沿用了表格的错误**。按 V2 的实现，正常 reset（`H_b = H_a + 1`）会被判成 `suspect`（"文件被替换"），而真正的文件替换（salt 变小）会被判成 `advanced`。**两个分支都指向错误的归因**——虽然两者都 fail-closed（不会放出错误数据），但 `reason` 全部错位，S5 的诊断会彻底失真，且"文件被替换"这个 `[X]` 边界会变成永远不触发的死代码。

更进一层：V2 把 `salt-1` 的语义写成"每次 checkpoint 递增"，据此推出"快照窗口内发生 64 次 checkpoint 不合理"。**这个前提本身是错的**。源码显示 salt-1 只在 **WAL reset** 时递增，普通 PASSIVE checkpoint 一个字节都不动（§2.3）。所以：

- `delta == 0` 不意味着"窗口内没有 checkpoint"，只意味着"窗口内没有 reset"；
- 差值上限的物理含义不是"checkpoint 次数"，而是"reset 次数"，两者的量级完全不同。

### 0.3 三条修订

| # | 修订 | 影响面 |
|---|---|---|
| **A** | 判定改为 **uint32 模差**（RFC 1982 序列号算术），不再用大小比较；`salt-2` 从"顺带比较"升为"方向确认器" | I2′ 的判定表与伪代码全部重写（§2.7/§2.8） |
| **B** | live 分支副作用按**五个操作**重新分解，明确每个操作对 db/wal/shm 的影响，并标注 Windows-only | 实现契约（§3） |
| **C** | D9′ 落成可实现规格：快照时间、过期状态、超期不得静默使用、无法证明一致性时 fail-closed | S1 的返回值契约（§4） |

### 0.4 本轮证据构成

| 等级 | 含义 | 数量 |
|---|---|---|
| `[D]` | SQLite 官方文档明文 | 9 条（附录 A） |
| `[S]` | SQLite 官方源码逐行可见 | 5 条（`wal.c`） |
| `[E]` | 第三轮合成库实验观察（本机 win32） | 12 条（引用实验报告） |
| `[I]` | 未验证推论 | 全文标注 |
| `[X]` | 无法保证的边界 | 6 处 |

> **本轮没有新增实验**（未获批准）。所有 `[E]` 均来自第三轮已通过的 U1a/U1b/U1c/U6。

---

## 1. 审查边界

### 1.1 基线

```
HEAD    a7c2a7509e3328a6c08914596534fb531409df36   (= origin/v0.2-dev)
branch  v0.2-dev
tag     v0.1.0-frozen  annotated a3dbf891 → commit 000ecf2f  (未重打未移动)
main    000ecf2febd8c872da3365bdcc6f321a70fe02f9   (未动)
```

### 1.2 本轮读取

| 来源 | 用途 |
|---|---|
| `wal.c` · `walRestartHdr()` / `walCheckpoint()` | 确认 salt-1 的递增位置与触发条件 |
| `fileformat2.html` §4.1 / §4.4 | salt 字段定义与 reset 语义 |
| `walformat.html` §2.1 | WAL-index 中 aSalt 的来源与字节序 |
| V1 / V2 / 实验报告 | 逐条比对，定位需推翻处 |
| `lib/db.js` | 复核 live 分支的现有实现约束 |

### 1.3 本轮未做

未建库、未连库、未执行 PRAGMA、未 checkpoint、未跑测试、未改 `lib/`、未改 CI、未 `git add/commit/push`。

唯一新增：本文件。

---

## 2. 最高优先级：WAL salt 方向重核

### 2.1 先把时间顺序钉死

V2 的错误根源是**没有在判定表里写清 `H_a` 与 `H_b` 谁先谁后**，导致"大于/小于"失去锚点。定义：

| 符号 | 读取时刻 | 在时间轴上的位置 | 语义 |
|---|---|---|---|
| `H_a` | `t_a` | **最早**（`t_a ≤ t_db0`，早于复制主库） | 窗口**左**边界，旧世代 |
| `H_b` | `t_b` | **最晚**（`t_b ≥ t_w1`，晚于复制 WAL） | 窗口**右**边界，新世代 |

```
时间轴：  t_a ──── t_db0 ... t_db1 ──── t_w0 ... t_w1 ──── t_b
           │                                                │
          H_a                                              H_b
        （旧）                                            （新）
```

**因此"前进"永远是 `H_b` 相对 `H_a` 前进**，即 `H_b.salt1` 比 `H_a.salt1` 大（模 2³²）。判据必须写成 `delta(H_a → H_b)`，而不是抽象的"两值比较"。

> 这看起来是措辞问题，实际是接口问题：如果函数签名写成 `compareGenerations(H_a, H_b)`，实现者极易把参数顺序写反。V3 的伪代码把它改成 `generationDelta(before, after)`，参数名即语义（§2.8）。

### 2.2 salt-1 到底什么时候变：文档与源码对照

#### 文档（两处措辞不一致）

`[D-1]` `fileformat2.html` §4.1 · WAL Header Format 表：

> | 16 | 4 | **Salt-1: random integer incremented with each checkpoint** |
> | 20 | 4 | **Salt-2: a different random number for each checkpoint** |

`[D-2]` `fileformat2.html` §4.4 · WAL Reset：

> After a complete checkpoint, if no other connections are in transactions that use the WAL, then subsequent write transactions can overwrite the WAL file from the beginning. This is called "resetting the WAL". **At the start of the first new write transaction, the WAL header salt-1 value is incremented and the salt-2 value is randomized.**

两处措辞不同：§4.1 说 "with each checkpoint"，§4.4 说 "at the start of the first new write transaction"（即 reset 时）。

#### 源码（决定性）

`[S-1]` `wal.c` · `walRestartHdr()`：

```c
/* ** The following is guaranteed when this function is called:
** **   a) the WRITER lock is held,
** **   b) the entire log file has been checkpointed, and
** **   c) any existing readers are reading exclusively from the database
** **      file - there are no readers that may attempt to read a frame from
** **      the log file.
*/
static void walRestartHdr(Wal *pWal, u32 salt1){
  volatile WalCkptInfo *pInfo = walCkptInfo(pWal);
  int i;
  u32 *aSalt = pWal->hdr.aSalt;       /* Big-endian salt values */
  pWal->nCkpt++;
  pWal->hdr.mxFrame = 0;

  sqlite3Put4byte((u8*)&aSalt[0], 1 + sqlite3Get4byte((u8*)&aSalt[0]));   // ← salt-1 += 1
  memcpy(&pWal->hdr.aSalt[1], &salt1, 4);                                 // ← salt-2 = 随机值

  walIndexWriteHdr(pWal);
  AtomicStore(&pInfo->nBackfill, 0);
  pInfo->nBackfillAttempted = 0;
  ...
}
```

`[S-2]` `wal.c` · `walCheckpoint()` 中调用 `walRestartHdr` 的**显式**入口（注意：只有 TRUNCATE 分支会真的调用）：

```c
if( rc==SQLITE_OK && eMode!=SQLITE_CHECKPOINT_PASSIVE ){
  assert( pWal->writeLock );
  if( pInfo->nBackfill<pWal->hdr.mxFrame ){
    rc = SQLITE_BUSY;
  }else if( eMode>=SQLITE_CHECKPOINT_RESTART ){
    u32 salt1;
    sqlite3_randomness(4, &salt1);
    assert( pInfo->nBackfill==pWal->hdr.mxFrame );
    rc = walBusyLock(pWal, xBusy, pBusyArg, WAL_READ_LOCK(1), WAL_NREADER-1);
    if( rc==SQLITE_OK ){
      if( eMode==SQLITE_CHECKPOINT_TRUNCATE ){
        ...
        walRestartHdr(pWal, salt1);
        rc = sqlite3OsTruncate(pWal->pWalFd, 0);
      }
      walUnlockExclusive(pWal, WAL_READ_LOCK(1), WAL_NREADER-1);
    }
  }
}
```

`[S-3]` 触发条件（四个必要条件，缺一不可）：

| 条件 | 源码依据 |
|---|---|
| checkpoint 模式为 **RESTART 或 TRUNCATE**（非 PASSIVE） | `eMode != SQLITE_CHECKPOINT_PASSIVE` 且 `eMode >= SQLITE_CHECKPOINT_RESTART` |
| WAL **已全部回填** | `nBackfill < mxFrame` → `SQLITE_BUSY`；继续需 `nBackfill == mxFrame` |
| 持写锁且能取到**全部读锁**（无活跃读者） | `assert(pWal->writeLock)` + `walBusyLock(..., WAL_READ_LOCK(1), WAL_NREADER-1)` |
| 连接可写（**只读连接永远到不了这里**） | 整段在写锁保护下；只读连接无写锁 |

#### 三条 reset 触发路径（必须区分，否则测试会写错）

`[S-2]` 的代码里有一个容易看漏的分支结构：

```c
}else if( eMode>=SQLITE_CHECKPOINT_RESTART ){
  ...
  if( rc==SQLITE_OK ){
    if( eMode==SQLITE_CHECKPOINT_TRUNCATE ){    // ← 只有 TRUNCATE 才进来
      walRestartHdr(pWal, salt1);
      rc = sqlite3OsTruncate(pWal->pWalFd, 0);
    }
    walUnlockExclusive(pWal, WAL_READ_LOCK(1), WAL_NREADER-1);
  }
}
```

即 **`wal_checkpoint(RESTART)` 本身不调用 `walRestartHdr`**。它做的是"等到 `nBackfill == mxFrame` 且拿到全部读锁，然后解锁退出"，把真正的 reset **留给下一个写者**。

于是有三条路径会改变 salt：

| # | 路径 | 何时改 salt | 观测难点 |
|---|---|---|---|
| **P1** | `PRAGMA wal_checkpoint(TRUNCATE)` | **立即**（`walRestartHdr` 同步调用） | 紧接着 `sqlite3OsTruncate(fd, 0)` 把 `-wal` 截成 0 字节 → **读不到头**，必须再写一个事务让头出现 |
| **P2** | 写者在 `nBackfill >= mxFrame` 且无读者时自动 rewind | 在写者**下一次写入**时 | 需要精确控制"回填完成 + 无读者 + 再写"三件事 |
| **P3** | `PRAGMA wal_checkpoint(RESTART)` | **不立即改**；只是为 P2 创造条件 | 单独测 P3 会得到 `delta === 0`，容易被误判为"PASSIVE 也不改 salt" |

`[D-10]` `wal.html` §2.2 对 P2 的描述（与 `WalCkptInfo` 结构体注释一致）：

> Whenever a write operation occurs, the writer checks how much progress the checkpointer has made, and **if the entire WAL has been transferred into the database and synced and if no readers are making use of the WAL, then the writer will rewind the WAL back to the beginning** and start putting new transactions at the beginning of the WAL.

> **`[I]` 诚实标注**：P2 对应的 `walFrames()` 代码体在本次抓取的源码中被截断，**未能逐行确认**。P2 的依据是 `[D-10]` 的文档原文 + `WalCkptInfo` 的结构体注释。若 §2.9 的 T-2 实验显示"P2 不发生"，则说明该路径在当前版本已变化，需重新核对。

#### 结论

> `[S]` **salt-1 只在 WAL reset 时递增，普通 PASSIVE checkpoint 不改变 salt。**
> 更精确：**PASSIVE 与 RESTART 都不直接改 salt，只有 TRUNCATE（P1）和写者自动 rewind（P2）会改。**
> `[D-1]` 表格中 "incremented with each checkpoint" 的措辞是不精确的；`[D-2]` 的描述才对应实现。
> 第三轮实验的 `[E]` 侧证据：U6 的五种模式中，`journal_mode` 与 WAL 无关，未涉及；U1a 中 `W.close()` 触发完整回填后 `-wal` 被直接删除，未能观测到 reset 后的 salt 值——**所以这条只靠文档与源码支撑，实验未覆盖**（见 §2.9 的测试设计 T-1/T-2）。

#### 对 I2′ 的三点后果

| 后果 | 说明 |
|---|---|
| **`delta == 0` 不等于"没有 checkpoint"** | 只等于"没有 reset"。窗口内完全可能有 PASSIVE checkpoint 在回填主库（此时 db 撕裂，但 WAL 未 reset，旧帧仍有效 → 重放可修复） |
| **`delta > 0` 不代表"刚做了 checkpoint"** | 代表"发生了 reset"，而 reset 的语义是 **WAL 被清空、旧帧全部失效**——这是唯一会破坏"WAL 是只追加历史"的操作 |
| **误报率的量级要重算** | V2 按"每次 checkpoint +1"估算，会把 PASSIVE checkpoint 也算进去，从而高估 reset 频率。实际频率约为"每写满 `wal_autocheckpoint` 页一次"（默认 1000 页） |

### 2.3 正常 reset 时 salt-1 的变化方向

`[S-1]` 的表达式：

```c
sqlite3Put4byte((u8*)&aSalt[0], 1 + sqlite3Get4byte((u8*)&aSalt[0]));
```

`sqlite3Get4byte` / `sqlite3Put4byte` 是**大端**读写（`aSalt` 注释明确写着 "Big-endian salt values"）。所以这是标准的 **uint32 数值加 1**：

```
reset 前：salt1 = 0x6A3F21B4
reset 后：salt1 = 0x6A3F21B5        ← 方向：递增
```

一次 reset 一次 +1。**不会跳变**（不存在 +N 的写法）。

方向总结：

| 事件 | `salt1` 变化 | `salt2` 变化 | `ckptSeq`（offset 12） |
|---|---|---|---|
| WAL 追加帧 | 不变 | 不变 | 不变 |
| PASSIVE checkpoint（部分或全部回填） | **不变** | **不变** | 不变 |
| FULL checkpoint（回填完但未 reset） | **不变** | **不变** | 不变 |
| **RESTART / TRUNCATE checkpoint（reset）** | **+1** | **重新随机** | **+1**（`pWal->nCkpt++`） |
| WAL 被删除（最后写连接关闭） | 文件消失 | — | — |
| 写者在下一次写入时自动 reset（`nBackfill==mxFrame` 且无读者） | **+1** | **重新随机** | **+1** |

> `ckptSeq` 与 `salt1` 同步递增（都来自 `walRestartHdr` 的同一次调用），所以它**不是独立判据**，而是 `salt1` 的冗余副本。可用作交叉校验：若 `salt1` 与 `ckptSeq` 的增量不一致 → 头被篡改或读到混合状态 → `suspect`。V2 把 `ckptSeq` 当独立字段比较，价值被高估了。

### 2.4 uint32 溢出（回绕）

`salt1` 是 4 字节无符号整数，`+1` 在 `0xFFFFFFFF` 处**回绕到 0**：

```
0xFFFFFFFF + 1 = 0x00000000      （合法的一次 reset）
```

这使"用大小比较判断前进"在**每 2³² 次 reset** 时失效一次：

| `H_a.salt1` | `H_b.salt1` | 真实事件 | 朴素比较 `H_b > H_a` | 正确结论 |
|---|---|---|---|---|
| `0xFFFFFFFF` | `0x00000000` | reset 1 次（回绕） | `false` → 判"回退" | **advanced（delta=1）** |
| `0x00000000` | `0x00000001` | reset 1 次 | `true` → advanced | advanced（delta=1） |
| `0xFFFFFFFE` | `0x00000001` | reset 3 次（回绕） | `false` → 判"回退" | advanced（delta=3） |

> 回绕本身极罕见（2³² 次 reset 才一次），但**朴素比较的错误方向是"把前进当回退"**，即把正常 reset 归因为"文件被替换"。这在诊断上是误导性的，也会让真正的文件替换淹没在噪音里。

#### 正确做法：模差（RFC 1982 序列号算术）

```
delta = (H_b.salt1 - H_a.salt1) mod 2^32        // 用无符号 32 位减法，JS 中需 >>> 0
```

`delta` 的解释（`K` 为允许的跳变上限）：

| `delta` | 含义 | 判定 |
|---|---|---|
| `0` | 无 reset | `same` |
| `1 … K` | 发生了 1…K 次 reset | `advanced` |
| `K+1 … 2^31-1` | 跳变过大，物理上不可能在窗口内发生 | `suspect` |
| `2^31 … 2^32-1` | **实际是"回退"**（等价于负增量） | `suspect` |

> `2^31` 是分界点的理论依据：模算术下 `delta` 与 `delta - 2^32` 等价，取绝对值小的那个解释。`delta > 2^31` 意味着"负向变化"，而 salt-1 只增不减 → 只能是文件被替换或头被篡改。

**JS 实现陷阱**：`a - b` 在 JS 中是浮点减法，对 32 位整数不会溢出，但结果可能是负数。必须写 `((a - b) >>> 0)` 才能得到 mod 2³² 的无符号值。若写成 `Math.abs(a-b)` 或在比较前做 `|0`，会引入符号错误。

### 2.5 salt-2 的作用

`[D-1]`：`Salt-2: a different random number for each checkpoint`
`[D-2]`：reset 时 `salt-2 value is randomized`
`[S-1]`：`sqlite3_randomness(4, &salt1); memcpy(&pWal->hdr.aSalt[1], &salt1, 4);`
`[D-3]` `wal.c` 头注释（原文）：

> After each checkpoint, the salt-1 value is incremented and the salt-2 value is randomized. **This prevents old and new frames in the WAL from being considered valid at the same time** and being checkpointing together following a crash.

三个作用，按重要性排序：

#### 作用 1：防止回绕后新旧帧同时有效（官方明示）

若只有 `salt-1`，经过 2³² 次 reset 后它回到原值，此时 WAL 文件里**尚未被覆写的旧帧**会与新头 salt 匹配 → 旧帧被误认为有效 → 恢复时把上上个世代的数据当成当前数据。`salt-2` 是 32 位随机数，使 `(salt1, salt2)` 的联合空间为 64 位，碰撞概率降到 2⁻³² 量级。

#### 作用 2：在我们判定中充当"方向确认器"（V3 新增）

`reset` 的定义是"`salt-1` +1 **且** `salt-2` 重随机"，两者是**同一个函数、同一次调用**里完成的（`[S-1]`）。因此可以建立两个不可能三角：

| 观测 | 物理上可能吗 | 判定 |
|---|---|---|
| `delta(salt1) > 0` **且** `salt2` 变了 | ✅ 正常 reset | `advanced` |
| `delta(salt1) > 0` **且** `salt2` **没变** | ❌ 不可能（reset 必然重随机 salt-2） | `suspect`（头被部分改写/读到混合状态） |
| `delta(salt1) == 0` **且** `salt2` 变了 | ❌ 不可能（salt-2 只在 reset 时变；除非 salt-1 恰好回绕了 2³² 次） | `suspect`（**文件被替换的强信号**） |
| `delta(salt1) == 0` **且** `salt2` 没变 | ✅ 无 reset | `same` |
| `delta(salt1) < 0`（即 `delta > 2^31`） | ❌ 不可能（salt-1 单调） | `suspect`（文件被替换） |

> 第三行是 V3 相对 V2 的**实质加强**：V2 只比较 `salt1`，无法区分"没 reset"与"文件被换成另一份 salt1 相同但 salt2 不同的库"。加入 salt2 后，"文件替换"的检出概率从"仅在 salt1 变小时"扩大到"salt1 相同但 salt2 不同时"。这是 §2.7 表格的关键一行。

#### 作用 3：字节序注意事项

`[D-4]` `walformat.html` §2.1：

> 32..39 aSalt — The two salt values copied from the WAL file header. These values are **in the byte-order of the WAL file**, which might be different from the native byte-order of the machine.

而 `[S-1]` 中 salt-2 的写入是 `memcpy`（**不做字节序转换**），salt-1 的写入是 `sqlite3Put4byte`（转成大端）。所以：

- `salt-1`：数值语义有效，`readUInt32BE(16)` 得到的值可以直接做模差；
- `salt-2`：**只有字节相等性有意义**，用 `readUInt32BE(20)` 得到的数值不代表任何"大小"，只能用于 `===` 比较。

> 实现约束：`salt2` 的比较必须是**字节级相等**（或同一读取方式下的 `===`），**不得**参与任何大小/排序运算。这一点必须写进代码注释，否则后人看到 `salt2` 是 uint32 就可能拿去做大小比较。

### 2.6 `K`（跳变上限）的物理含义与取值

V2 把 `K=64` 解释为"64 次 checkpoint 不合理"。按 §2.2，正确解释是"64 次 **reset** 不合理"。两者的量级差三个数量级。

推导：

```
reset 频率上界 ≈ (写吞吐 / wal_autocheckpoint 页数) × pageSize
默认 wal_autocheckpoint = 1000 页，pageSize = 4096 → 每次 reset 对应 ≈ 4 MB 写入
```

| 场景 | 写吞吐 | reset 间隔 | 100 ms 窗口内 reset 次数 |
|---|---|---|---|
| 典型 agent 会话 | 1 MB/s | 4 s | **0** |
| 高频写入 | 50 MB/s | 80 ms | 1–2 |
| 极端（小 `wal_autocheckpoint` + 高吞吐） | 500 MB/s | 8 ms | ~12 |
| 显式循环调用 `wal_checkpoint(TRUNCATE)` | 无上限 | 由调用方决定 | **可能很大** |

结论：

- `K=64` 在"正常 autocheckpoint"场景下**过于宽松**（永远触发不到），但也不会有害；
- 真正需要防的是"显式 TRUNCATE 循环"，此时 `K=64` 可能被突破 → 误判为 `suspect`。**但这种情况本身就该 fail-closed**（说明有人在反复清空 WAL，快照不可信）。
- 因此 `K=64` 可以保留，但**理由必须改写**：它是"防御性上限"，不是"经验频率"。

> `K` 不应写死。建议做成常量并附注释：`WAL_RESET_DELTA_LIMIT = 64  // 防御性上限；超过则视为异常而非正常 reset`。S5 若观测到真实分布，再调整。

#### 一个反直觉但重要的推论：`delta` 长期为 0 不是"检测失效"

若某个工作区满足以下任一条件，`delta` 会**永远是 0**：

- 应用只用默认的 PASSIVE autocheckpoint（不显式 RESTART/TRUNCATE）；
- 且**长期存在至少一个读者**（例如 v0.1 的缓存长连接，或 meow 自己的读事务），使 `nBackfill` 无法追上 `mxFrame`；
- 因此 P2 的"无读者"条件不成立，写者永远不 rewind。

此时 I2′ 的检出能力为**零**。但这不是问题，因为：

> **reset 不发生 ⟹ WAL 从未被清空 ⟹ 旧帧始终有效 ⟹ "WAL 是只追加历史"这个前提反而更稳固 ⟹ 定理 T（前缀单调）的适用性更强。**

换句话说：**I2′ 的检出能力与"需要被检出的风险"是同向消长的**。reset 越少，越不需要它；reset 越多，它越能抓到。这个性质让 I2′ 成为一个"不会漏掉自身适用场景"的判据。

> `[I]`：本推论依赖"读者缺失导致 checkpoint 无法完成 reset"这一机制。第三轮 U1b 已用 `[E]` 证实"读者持事务时写者的 checkpoint 完全无法推进"（db 一字节未变），但那是**写者 close 时的 checkpoint**，与"长期读者的持续阻塞"未必等价。列为待验证项。

### 2.7 修订后的判定表

输入：`H_a`（窗口左边界，旧）、`H_b`（窗口右边界，新）。两者都是 §2.8 的 `readWalHeader()` 返回值，且各自通过了头自校验。

前置：若 `H_a` 或 `H_b` 任一为 `absent` / `short` / `bad-header-checksum` / `bad-magic`，**不进入本表**，直接按 §2.8 的状态机处理。

| # | `H_a.magic` / `pageSize` | `delta = (H_b.salt1 - H_a.salt1) >>> 0` | `salt2` 相等？ | 判定 | reason | 动作 |
|---|---|---|---|---|---|---|
| 1 | 与 `H_b` **不同** | — | — | `suspect` | `wal-identity` | fail-closed |
| 2 | 相同 | `0` | **是** | `same` | — | 放行 |
| 3 | 相同 | `0` | **否** | `suspect` | `wal-identity`（salt-1 未变但 salt-2 变了 ⟹ 不是同一部 WAL 的历史） | fail-closed |
| 4 | 相同 | `1 … K` | **否** | `advanced` | `wal-reset` | fail-closed（可重试 1 次） |
| 5 | 相同 | `1 … K` | **是** | `suspect` | `wal-header-inconsistent`（reset 必改 salt-2） | fail-closed |
| 6 | 相同 | `K+1 … 2^31-1` | 任意 | `suspect` | `wal-reset-burst` | fail-closed |
| 7 | 相同 | `2^31 … 2^32-1`（即"回退"） | 任意 | `suspect` | `wal-identity`（salt-1 单调，回退只能是文件替换） | fail-closed |

**与 V2 的差异（逐行）**：

| 行 | V2 的写法 | V3 的写法 | 修的是什么 |
|---|---|---|---|
| 1 | 未检查 `magic`/`pageSize` | 新增 | V2 只比 salt，页大小变了也放行 |
| 2 | `salt1 === salt1 && salt2 === salt2` → same | 改为 `delta == 0 && salt2 相等` | 语义等价，但用 delta 统一了算术 |
| 3 | **不存在** | 新增 | V2 漏了"salt1 同但 salt2 不同"这个文件替换信号 |
| 4 | **写成 `H_a > H_b`**（反的） | 改为 `delta ∈ [1,K]` 且 salt2 变了 | **方向修正 + 加 salt2 确认** |
| 5 | 不存在 | 新增 | 头不一致的检出 |
| 6 | `差值 > 64 → suspect`（方向也反） | 改为 `delta ∈ (K, 2^31)` | 方向修正 + 明确上界 |
| 7 | **写成 `H_a < H_b`（回退）** | 改为 `delta ∈ [2^31, 2^32)` | **方向修正 + 覆盖回绕** |

### 2.8 正确的伪代码（不是只改文字）

V2 的伪代码块沿用了错误方向，必须整体替换。以下为可直接转成 JS 的实现：

```js
// ─────────────────────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────────────────────
const WAL_MAGIC_BE = 0x377f0683;   // 大端校验和
const WAL_MAGIC_LE = 0x377f0682;   // 小端校验和
const RESET_DELTA_LIMIT = 64;      // 防御性上限，非经验频率
const U32 = 0x100000000;
const HALF = 0x80000000;

// ─────────────────────────────────────────────────────────────
// 读 WAL 头（含自校验，[D-5]：Checksum-1/2 覆盖前 24 字节）
// ─────────────────────────────────────────────────────────────
function readWalHeader(fd) {
  const buf = readExactly(fd, 0, 32);
  if (buf === null) return { state: 'absent' };
  if (buf.length < 32) return { state: 'short', size: buf.length };

  const magic = buf.readUInt32BE(0);
  if (magic !== WAL_MAGIC_BE && magic !== WAL_MAGIC_LE) {
    return { state: 'bad-magic', magic: '0x' + magic.toString(16) };
  }
  // 头自校验：用 magic 决定计算字节序（0x83→BE，0x82→LE），
  // 结果始终按大端存储（[D-6]）
  if (!verifyHeaderChecksum(buf)) {
    return { state: 'bad-header-checksum' };
  }
  return {
    state: 'ok',
    magic,
    pageSize: buf.readUInt32BE(8),
    ckptSeq: buf.readUInt32BE(12),
    salt1: buf.readUInt32BE(16),   // 数值语义有效
    salt2: buf.readUInt32BE(20),   // 仅相等性有意义，禁止比较大小
  };
}

// ─────────────────────────────────────────────────────────────
// 世代增量：before = H_a（旧），after = H_b（新）
// 参数名即语义，杜绝调用方写反
// ─────────────────────────────────────────────────────────────
function generationDelta(before, after) {
  // 1) 身份：magic 与 pageSize 必须一致
  if (before.magic !== after.magic || before.pageSize !== after.pageSize) {
    return { verdict: 'suspect', reason: 'wal-identity',
             detail: `magic ${before.magic}->${after.magic}, pageSize ${before.pageSize}->${after.pageSize}` };
  }

  // 2) 模差：必须用 >>> 0 得到 mod 2^32 的无符号值
  //    禁止 Math.abs / 有符号减法 / |0
  const delta = ((after.salt1 - before.salt1) >>> 0);
  const salt2Same = (after.salt2 === before.salt2);

  // 3) 分类
  if (delta === 0) {
    if (salt2Same) return { verdict: 'same', delta, ckptSeqDelta: ((after.ckptSeq - before.ckptSeq) >>> 0) };
    // salt-1 未变但 salt-2 变了：reset 必然同时改两者，故此组合不可能
    return { verdict: 'suspect', reason: 'wal-identity', delta,
             detail: 'salt-1 unchanged but salt-2 changed' };
  }

  if (delta <= RESET_DELTA_LIMIT) {
    if (!salt2Same) {
      // 正常 reset：salt-1 +N 且 salt-2 重随机
      return { verdict: 'advanced', reason: 'wal-reset', delta };
    }
    // reset 必然重随机 salt-2；salt-2 未变说明头只被写了一半或来自不同来源
    return { verdict: 'suspect', reason: 'wal-header-inconsistent', delta,
             detail: 'salt-1 advanced but salt-2 unchanged' };
  }

  if (delta < HALF) {
    return { verdict: 'suspect', reason: 'wal-reset-burst', delta };
  }

  // delta >= 2^31：等价于负增量 —— salt-1 单调，回退只能是文件被替换
  return { verdict: 'suspect', reason: 'wal-identity', delta,
           detail: 'salt-1 appears to go backwards (uint32 wraparound semantics)' };
}

// ─────────────────────────────────────────────────────────────
// 完整判定状态机（含 absent / 单边缺失）
// ─────────────────────────────────────────────────────────────
function judgeGenerations(ha, hb, walCopiedOk) {
  const A_OK = ha.state === 'ok';
  const B_OK = hb.state === 'ok';

  if (A_OK && !B_OK) {
    // 窗口内 WAL 消失：删除前必有全量回填，若我们在回填中途复制则无帧可修复
    return { verdict: 'suspect', reason: 'wal-vanished' };
  }
  if (!A_OK && !B_OK) {
    // 窗口两侧都没有 WAL —— 若 t0 前主库已完整回填，这是合法的"无 WAL"状态
    // 但仍需 walCopiedOk 之外的信息；保守起见交给调用方走 direct 分支
    return { verdict: 'none', reason: 'no-wal-both-sides' };
  }
  if (!A_OK && B_OK) {
    // t_a 时无 WAL，t_b 时有：窗口内有写者新建了 WAL
    // 我们复制的主库可能是"无 WAL 时代"的状态，其完整性不可判
    return { verdict: 'suspect', reason: 'wal-appeared' };
  }
  if (!walCopiedOk) {
    return { verdict: 'suspect', reason: 'wal-copy-failed' };
  }
  return generationDelta(ha, hb);
}
```

**这段伪代码解决的四个问题**：

1. `delta` 用 `>>> 0`，正面处理 uint32 回绕；
2. 参数名 `before / after` 而非 `H_a / H_b`，调用方不可能写反；
3. `salt2` 从"顺带比较"升为"方向确认"（三处：行 3/4/5）；
4. 把 V2 分散在正文里的 absent/short 处理收进一个状态机，避免实现时漏掉 `wal-vanished` 与 `wal-appeared`。

### 2.9 测试设计（覆盖正向递增、回退、溢出、文件替换）

> 本轮**只设计不执行**。所有用例在 `os.tmpdir()` 合成库上进行，遵守第三轮的三重沙箱断言。

#### 共同夹具

```js
// 制造一个可用的 WAL：写入若干事务，wal_autocheckpoint=0
function makeWal(dir, rows = 2000) { ... }

// 强制一次 reset 并让 WAL 头重新可读。
//
// 注意（源码校正）：wal_checkpoint(RESTART) **不会**立即改 salt，
// 它只是等到 nBackfill==mxFrame 并释放读锁，把真正的 reset 留给下一个写者。
// 只有 TRUNCATE 会同步调用 walRestartHdr，但随后把 -wal 截成 0 字节，
// 此时读不到头 —— 必须再写一个事务，WAL 头才会带着新 salt 落盘。
// 便捷读取：直接读文件，不依赖连接（避免"读之前 close 把 wal 删了"）
function readWalHeaderOf(dbPath) {
  return readWalHeader(openReadOnlyFd(dbPath + '-wal'));   // 见 §2.8
}

function forceResetTruncate(dbPath) {
  const c = new DatabaseSync(dbPath);
  c.exec('PRAGMA journal_mode = WAL');
  c.exec('PRAGMA wal_autocheckpoint = 0');
  c.exec('PRAGMA wal_checkpoint(TRUNCATE)');      // P1：立即 reset + 截断到 0
  c.exec('BEGIN IMMEDIATE');                       // 再写一个事务，让头出现
  c.prepare('INSERT INTO t(x) VALUES (?)').run(-1);
  c.exec('COMMIT');
  // 关键顺序：必须"先读头、后 close"。close 会做最后一次 checkpoint 并删除 -wal，
  // 若先 close 再读，H_b 会变成 absent（第三轮 U1a 已证实这一点）
  const after = readWalHeaderOf(dbPath);
  c.close();
  return after;
}

// P2 路径：RESTART 之后由"下一个写者"完成 reset（walFrames 自动 rewind）
function forceResetViaWriter(dbPath) {
  const c = new DatabaseSync(dbPath);
  c.exec('PRAGMA journal_mode = WAL');
  c.exec('PRAGMA wal_autocheckpoint = 0');
  c.exec('PRAGMA wal_checkpoint(RESTART)');        // 只准备，不改 salt
  const before = readWalHeaderOf(dbPath);          // 期望：delta === 0
  c.exec('BEGIN IMMEDIATE');                       // 写者在此处触发 rewind
  c.prepare('INSERT INTO t(x) VALUES (?)').run(-2);
  c.exec('COMMIT');
  const after = readWalHeaderOf(dbPath);           // 期望：salt-1 +1（必须在 close 之前读）
  c.close();
  return { before, after };
}

// 直接改写 WAL 头（用于构造溢出/篡改场景），必须重算头校验和
function patchWalHeader(dbPath, { salt1, salt2, keepChecksum }) { ... }
```

#### 用例清单

| # | 用例 | 构造 | 期望 `verdict` / `reason` | 判别什么 |
|---|---|---|---|---|
| **T-1** | 正向递增（P1，TRUNCATE） | 记 `H_a` → `forceResetTruncate()` → 记 `H_b` | `advanced` / `wal-reset`，`delta === 1` | 基本方向正确 |
| **T-2** | 正向递增（P2，写者 rewind） | `forceResetViaWriter()`：RESTART 前后 `delta === 0`，再写一事务后 `delta === 1` | 分两步断言 | **验证 P2 是否存在**；若第二步 `delta === 0`，说明源码/文档描述已变化 |
| **T-2b** | 连续 3 次 reset | 连续 3 次 `forceResetTruncate()` | `advanced`，`delta === 3` | 多次 reset 累加 |
| **T-3** | 无 reset（仅 append） | 记 `H_a` → 再写 10 个事务 → 记 `H_b` | `same`，`delta === 0` | 证明 append 不改 salt |
| **T-4** | **PASSIVE checkpoint 不改 salt** | 记 `H_a` → `wal_checkpoint(PASSIVE)` → 记 `H_b` | `same`，`delta === 0` | **验证 §2.2 的核心结论**；若此用例失败，说明源码解读有误 |
| **T-4b** | **RESTART checkpoint 本身不改 salt** | 记 `H_a` → `wal_checkpoint(RESTART)` → 记 `H_b`（不写入） | `same`，`delta === 0` | 验证"RESTART 只是准备"这一易错点 |
| **T-5** | 回退（模拟文件替换） | 复制一份 WAL，把 `salt1` 改成 `H_a.salt1 - 1`（重算头校验和） | `suspect` / `wal-identity` | 回退分支 |
| **T-6** | **uint32 溢出** | 把 `H_a` 的 `salt1` 篡改为 `0xFFFFFFFF`（重算校验和）→ 触发 1 次 reset → `H_b.salt1 === 0` | `advanced`，`delta === 1`（**不得判为 suspect**） | 回绕处方向正确 |
| **T-7** | 溢出 + 朴素比较的对照 | 同 T-6，但用 `(hb.salt1 > ha.salt1)` 判定 | 对照结果为 `false`（错误），证明必须用模差 | 记录反例，防止实现回退 |
| **T-8** | salt-1 同但 salt-2 不同 | 篡改 `salt2` 而保持 `salt1` | `suspect` / `wal-identity` | §2.7 行 3（V3 新增） |
| **T-9** | salt-1 前进但 salt-2 未变 | 篡改 `salt1` +1，保持 `salt2` | `suspect` / `wal-header-inconsistent` | §2.7 行 5（V3 新增） |
| **T-10** | 头校验和损坏 | 改 `salt1` 但**不**重算校验和 | `readWalHeader` 返回 `bad-header-checksum`（不进判定表） | 头自校验有效 |
| **T-11** | 整库替换（同 pageSize） | 新建另一个库，把它的 db+wal 覆盖到当前目录 | `suspect`（大概率）；若新库 `salt1` 恰好更大且 `delta ≤ K`，则**漏检** | `[X]` 边界实证 |
| **T-12** | `pageSize` 变化 | 篡改 `pageSize` 字段 | `suspect` / `wal-identity` | §2.7 行 1 |
| **T-13** | `wal-vanished` | 记 `H_a` → 关闭所有连接（触发删 WAL）→ 记 `H_b` | `suspect` / `wal-vanished` | 状态机分支 |
| **T-14** | `wal-appeared` | 记 `H_a`（无 WAL）→ 新建 WAL → 记 `H_b` | `suspect` / `wal-appeared` | 状态机分支 |

**T-4 是最关键的一条**：它是唯一能证伪"§2.2 的源码解读"的用例。如果 PASSIVE checkpoint 也改 salt，那么 `[S-3]` 的条件表就错了，整个 `delta` 语义要重写。**建议把它排在 U 系列实验的第一位。**

**T-11 的诚实表述**：整库替换的检出是**概率性的**，不是保证。必须在测试里明确标注"此用例允许通过（漏检）"，否则会写出一个必然失败的断言。

---

## 3. live 分支副作用重整理

> 依据全部来自第三轮实验（`[E]`，win32 + NTFS），V2 的分组过粗（把"打开"和"第一次读"混为一谈）。

### 3.1 五个操作的精确定义

| # | 操作 | 定义 | 实验出处 |
|---|---|---|---|
| **O1** | 只读连接**打开** | `new DatabaseSync(path, { readOnly: true })`，构造后**不执行任何语句** | U1a S0→S1 |
| **O2** | **第一次 SELECT** | 在 O1 的连接上执行第一条读语句（隐式开启读事务，取 SHARED 锁，建立 end mark） | U1b S0→S1 |
| **O3** | 只读连接**关闭** | `conn.close()` | U1a S2b→S3；U1b S2→S3；U1c S2→S3 |
| **O4** | **写连接关闭**（meow 侧） | 另一个连接 `close()`，且它是最后一个**可写**连接 | U1a S1→S2 |
| **O5** | **WAL/SHM 被删后再次读取** | 在 O4 之后，用**已打开**的只读连接继续读 | U1a S2→S2b |

### 3.2 逐操作 × 三文件影响矩阵

| 操作 | 主库 `memory.db` | `-wal` | `-shm` | 证据 |
|---|---|---|---|---|
| **O1 只读打开（空闲）** | **不变**（SHA 同 S0） | **不变**（大小/SHA 同 S0） | **不变**（大小/SHA 同 S0） | U1a S0=S1 完全一致 |
| **O2 第一次 SELECT** | **不变** | **不变** | **改变**（SHA `ee858f2b`→`ba0a317a`） | U1b S0→S1 |
| **O3 只读关闭** | **不变** | **不变** | **不变** | U1a S2b=S3；U1b S2=S3；U1c S2=S3 |
| **O4 写连接关闭** | **改变**（4096→28672，SHA `2fb9e76b`→`fa9c2bbd`） | **被删除** | **被删除** | U1a S1→S2 |
| **O5 删后再次读取** | **不变**（SHA 同 S2） | **被创建（0 字节）** | **被创建（32 768 字节）** | U1a S2→S2b |

### 3.3 三个必须分开表述的结论

#### 结论 A：我们的连接**不会**修改主库与 WAL

- O1、O2、O3、O5 四个操作中，主库 SHA-256 **全程不变**（U1a 的 `2fb9e76b…` 在 S0/S1 与 `fa9c2bbd…` 在 S2/S2b/S3 各自稳定，变化点唯一地落在 O4）；
- O2 只改 `-shm`，不改 `-wal`（U1b：`walSha` 全程 `ae350a67`）；
- 因此"不修改主库、不修改 WAL"是**可以承诺**的。

#### 结论 B：我们的连接**会**写 `-shm`，且**会**在缺失时创建 `-shm` 与 `-wal`

- O2 的 `shm` SHA 变化是"写读标记"的直接证据（`[D-7]`：`read-mark[0..4]` 五个读标记）；
- O5 的"重建"是更强的副作用：不仅写，还**创建**，且关闭时**不清理**（S3/S4 仍在）；
- 因此"零写入"**不可承诺**。可承诺的最强表述是：

> **不修改主库字节、不修改 `-wal` 字节；但会写 `-shm`，并在 `-shm`/`-wal` 缺失时创建它们（不清理）。**

#### 结论 C：O4 是 meow 的行为，不是我们的副作用，但它决定了我们的缓存是否失效

- O4 删除 `-wal`/`-shm` 时，我们的只读连接**仍打开着**（V2 §6.2 曾担心这是我们造成的，实验否定了）；
- 但 O4 之后，我们手里的连接指向已删除的 inode；O5 的读取会"复活"文件；
- 因此**缓存连接的生命周期必须与 `-shm` 的存在性绑定**，而不是与进程生命周期绑定（v0.1 的 `connections` Map 是后者）。

### 3.4 哪些结论仅适用于 Windows + NTFS

| 结论 | 可外推到 Linux？ | 理由 |
|---|---|---|
| O1 空闲打开不改任何文件 | `[I]` 未知 | Linux 上打开 shm 会 mmap，`mmap` 本身不写；但 SQLite 可能在 `open` 时就初始化 wal-index（写 shm 头） |
| O2 第一次 SELECT 改 shm | `[I]` **很可能相同**（写读标记是 WAL 协议的一部分，与平台无关） | 需实测 |
| O3 只读关闭无副作用 | `[I]` 未知 | Linux 上 `sqlite3WalClose` 的 `readOnly` 分支可能与 Windows 不同 |
| O4 写连接关闭删除 wal/shm | `[E]` **Windows 特有风险最高** | NTFS 的 delete-pending 与 POSIX unlink 语义不同：POSIX 下 unlink 后 inode 由仍打开的文件维持，Windows 下目录项消失但句柄有效。**"只读连接不影响删除"这一条在两个平台可能不同** |
| O5 删后读取重建 shm/wal | `[E]` **不可外推** | 这是最依赖文件系统语义的一条。POSIX 下已 mmap 的 shm 被 unlink 后仍可用，SQLite 未必触发重建 |
| `errcode 776 = SQLITE_READONLY_ROLLBACK` | ✅ 可外推 | 错误码跨平台（`[D]` 级） |
| hot journal 的 magic/nRec 布局 | ✅ 可外推 | 格式跨平台（`[D]` 级） |
| 崩溃遗留 WAL 可被只读连接读出 | ✅ 可外推 | WAL 恢复机制与平台无关（`[D]` 级） |

> **表述纪律**：报告与 README 中凡是涉及 O4/O5 的句子，必须带限定词"在 Windows + NTFS 上观察到"。不得写成"只读连接会重建 shm"这种无条件陈述。

### 3.5 修订后的 live 前置条件（含 O5 的处理）

```
开启 live 分支前：
  1. hdr[18]===2 && hdr[19]===2
  2. exists(-wal) && exists(-shm)          ← 两者都要，缺一走 snapshot
  3. access(-shm, W_OK)                    ← 保守：不可写则不试
  4. readWalHeader(-wal) → ok（头自校验）
  5. H_a = 上述头（必须在复制主库之前，见 V2 §2.1 R1）

打开后：
  6. 复核 exists(-wal) && exists(-shm)     ← 若打开前不在、打开后出现 → live-created-artifact
  7. BEGIN + 首条 SELECT                   ← 确认拿到 SHARED 锁

使用中（每轮读取前）：
  8. 检查 H_b = readWalHeader(-wal)
     - absent  → 上一轮被 O4 删了 → 降级 / 重新走 snapshot
     - 与 H_a 的 delta ≠ 0 → reset 发生 → 本连接失效，重建

关闭：
  9. COMMIT（或 ROLLBACK）
 10. close()
```

**新增的必要性说明（第 8 步）**：v0.1 缓存连接永不重验。U1a 证明 O4 之后文件消失、O5 会复活它们——如果不重验，我们会一直用一个"指向已删除 inode 的连接"，读到的是**复活出来的 0 字节 WAL + 空 shm 所对应的主库**。这次 U1a 中读到的 2000 行是对的（因为 O4 已完成全量回填），但那是"恰好正确"，不是保证。

---

## 4. D9′ 产品语义（canonical 规格）

> 你给的五条要求：允许有限陈旧、必须记录快照时间、必须定义过期状态、超过有效期限不得静默使用、一致性无法证明时 fail-closed。`maxAge` 不写死。

### 4.1 定义"陈旧"

先把三个时间分开，否则 `maxAge` 无从定义：

| 时间 | 含义 | 可否获得 |
|---|---|---|
| `commitAt` | 最后一个被读到的提交在**真实世界**发生的时刻 | **不可得**。WAL 帧不含时间戳；`memory.db` 的行里有 `updated_at`（业务字段，不等于提交时间） |
| `copyAt` | 我们复制 WAL 完成的时刻 | 可得（`Date.now()`） |
| `readAt` | 我们把数据读进内存的时刻 | 可得 |

因此：

> **`age = readAt - copyAt`**，且必须声明：`age` 是"数据陈旧程度的**上界**"，不是精确值。真实陈旧度可能更大（因为我们复制到的 WAL 本身就落后于最新提交），但不会更小。

这条是 D9′ 的基石。任何"我们保证数据不超过 N 秒旧"的表述都是**错的**——正确表述是"我们保证**我们复制到的那个状态**距读取时刻不超过 N 秒"。

### 4.2 快照时间记录（字段设计）

`snapshot.json`：

```jsonc
{
  "schema": 1,
  "workspaceRealpath": "C:\\...\\.dsh-meow",
  "mode": "snapshot",              // snapshot | live | direct
  "copyAt": 1795759873251,         // epoch ms，WAL 复制完成时刻
  "copyAtMonotonic": "123456.789", // process.hrtime 的相对值，仅同进程内可比较
  "copyDurationMs": 37,
  "dbSha256": "fa9c2bbd…",         // 复制完成后副本的哈希
  "walSha256": "ae350a67…",
  "walSize": 469712,
  "generation": {                  // I2′ 的产物
    "salt1": 1643875248,
    "salt2": 3410427061,
    "ckptSeq": 0,
    "delta": 0,
    "verdict": "same"
  },
  "boundary": {                    // I3b 的产物
    "lastCommitFrame": 114,
    "dbPagesAtLastCommit": 7,
    "pageCount": 7,
    "quickCheck": "ok"
  },
  "sourceFingerprint": {           // I1′ 的产物（advisory）
    "db": { "size": 28672, "mtimeNs": "…", "ino": "…", "dev": "…" }
  }
}
```

**为什么同时记 wall clock 和 monotonic**：

- wall clock 是**唯一跨进程、跨重启可用**的时间，但会被 NTP 校正、用户改表、夏令时影响 → 可能回拨；
- monotonic 不受回拨影响，但只在同进程内有意义（重启后归零）；
- 因此：**同进程内优先用 monotonic 计算 age；跨进程 fallback 到 wall clock，并检测回拨**（`copyAt > now` 即判为时钟异常）。

### 4.3 过期状态定义

```
fresh    : age ≤ maxAge                     → 可正常使用
stale    : age > maxAge                     → 不得静默使用（见 4.4）
unknown  : copyAt 缺失 / 无法解析 / 检测到时钟回拨  → 按 stale 处理
```

`unknown` 必须**降级为 stale**，不能"因为不知道就放行"。这是 fail-closed 的具体落点。

### 4.4 超过有效期限不得静默使用

"不静默"意味着三种允许的动作，且必须**留下痕迹**：

| 允许的动作 | 适用 | 记录 |
|---|---|---|
| **a) 重新取快照** | age 超限但源库可读 | `status.snapshotRefreshed = true`，旧的 `copyAt` 计入 `refreshCount` |
| **b) 跳过本轮召回** | 重新取也失败 | `status.skipped = 'snapshot-stale'`，写 `recall.log` |
| **c) 显式降级并标注**（仅当产品允许） | 用户可感知的场景 | 注入内容前加可见标记 `[stale: 3h]`；**不得默认开启** |

**禁止**：把 stale 数据当作 fresh 注入而不留任何记录。这是唯一被明令禁止的行为。

### 4.5 一致性无法证明时 fail-closed（清单）

以下条件任一成立 → **本轮不注入**，记 reason，**不得降级为"尽力而为"**：

| # | 条件 | reason | 来源 |
|---|---|---|---|
| 1 | `generationDelta` 返回 `suspect`（任意 reason） | `wal-identity` / `wal-reset-burst` / `wal-header-inconsistent` | §2.7 |
| 2 | `H_a` 或 `H_b` 头自校验失败 | `wal-header-corrupt` | §2.8 |
| 3 | `H_a` 有、`H_b` 无 | `wal-vanished` | §2.8 |
| 4 | `H_a` 无、`H_b` 有 | `wal-appeared` | §2.8 |
| 5 | `quick_check` 非 `ok` | `snapshot-corrupt` | I3a |
| 6 | `pageCount !== dbPagesAtLastCommit` | `snapshot-boundary-mismatch` | I3b |
| 7 | hot journal 且只读连接返回 776 | `journal-hot-confirmed` | U6 `[E]` |
| 8 | 只读连接返回 `SQLITE_BUSY` / `SQLITE_LOCKED` | `source-busy` | — |
| 9 | 副本目录无 `ok` 标记 | `snapshot-incomplete` | V2 §6.4 |
| 10 | `age` 为 `stale` 或 `unknown` | `snapshot-stale` | §4.3 |

> 注意第 10 条：**过期也属于"无法证明可用"**，与第 1–9 条同级，不是"警告"。

### 4.6 `maxAge` 的裁决框架（不写死）

给出决策所需的信息，具体值留人工定：

| 方案 | `maxAge` | 优点 | 代价 | 适用前提 |
|---|---|---|---|---|
| **T0 严格** | `0`（不允许任何陈旧 → 实际上禁用 snapshot 分支） | 语义最干净 | 无 shm 时完全不可用；S1 价值归零 | 若产品要求"必须最新"，且不愿接受 `backup()` 的副作用 |
| **T1 会话级** | `≈ 1 个 agent 会话的轮次间隔`（如 5 min） | 与用户感知的"上下文新鲜度"对齐 | 长会话中可能频繁重取 | 默认推荐 |
| **T2 短** | `30 s` | 接近"实时" | 复制成本高（每 30s 一次全库拷贝） | 库很小（< 5 MB）且写入频繁 |
| **T3 长** | `1 h` | 复制成本最低 | 用户可能看到明显过时的记忆 | 只读型工作区 |

**决策必须回答的三个问题**（否则 `maxAge` 无意义）：

1. 用户能否感知"记忆比当前会话落后"？落后多少会被认为是 bug？
2. 库的大小分布（决定一次复制的成本）？
3. meow 的写入频率（决定 WAL 多久 reset 一次，进而决定 live 命中率）？

**建议的默认行为（供裁决，不是写死）**：

```
maxAge 缺省为 null  → 语义 = "不限制，但必须记录 age，且 status 里可见"
maxAge 配置后        → 按 §4.3/§4.4 执行
```

理由：在没有产品数据之前，硬编码一个数字会让 S1 的行为无法解释；`null` 至少保证"可观测"，把决策留给有数据的人。

---

## 5. 跨平台边界

### 5.1 不得外推的清单（与 §3.4 呼应，此处按"风险方向"排序）

| # | 结论 | 外推风险 | 若外推错误，后果 |
|---|---|---|---|
| 1 | O4 写连接关闭会删除 wal/shm，**且无视只读连接** | **最高**。POSIX unlink 与 NTFS delete-pending 语义不同 | 若 Linux 上不删，则"shm 残留"场景不存在；若 Linux 上删得更彻底，只读连接的 inode 行为可能不同 |
| 2 | O5 删后读取会重建 shm + 0 字节 wal | **高**。POSIX 下已 mmap 的文件被 unlink 后仍可读写，SQLite 可能不触发重建 | 若 Linux 上不重建，则"零写入"在 Linux 上反而成立——**结论方向会反转** |
| 3 | O3 只读关闭无副作用 | 中 | 若 Linux 上 close 触发 checkpoint，阻断项 U1 在 Linux 上复活 |
| 4 | O1 空闲打开不改文件 | 低 | 影响极小 |
| 5 | `errcode 776` / journal magic / WAL 恢复 | **无风险**（`[D]` 级，跨平台） | — |

### 5.2 Linux CI 实验计划（**不改 CI**，仅提计划）

目标：把 §5.1 的 1–3 号风险变成 `[E]`。

| 阶段 | 内容 | 判据 | 成本 |
|---|---|---|---|
| **L0** | 在现有 `ubuntu-latest` job 里**手动**跑一次 `node scripts/experiments/s1-probe.mjs --only=u1a,u1b,u1c,u6` | 能跑通、产出 JSON | 5 分钟（本地 docker 或临时 workflow，不入库） |
| **L1** | 比对四项实验在 Linux 与 Windows 的 `analysis` 字段差异 | 差异项逐条登记 | 30 分钟 |
| **L2** | 新增 U2（shm 不可写）：Linux 用 `chmod 0444` + `chmod 0555 dir`；Windows 用 `icacls /deny` | 记录打开是否成功、读到什么 | 1 小时 |
| **L3** | 把 U1a/U1b/U1c 固化为 CI 的**非阻塞**步骤（`continue-on-error: true`），先观察 2 周 | 观察跨版本/跨平台稳定性 | 一次性改动 |
| **L4** | 稳定后转为阻塞步骤 | 全绿 | — |

**L0 的具体做法（不入库）**：

```bash
# 本地 docker，不改任何 CI 文件
docker run --rm -v "$PWD:/w" -w /w node:22-bookworm \
  node scripts/experiments/s1-probe.mjs --only=u1a,u1b,u1c,u6 --json=/tmp/out.json
docker run --rm -v "$PWD:/w" -w /w node:24-bookworm \
  node scripts/experiments/s1-probe.mjs --only=u1a,u1b,u1c,u6 --json=/tmp/out24.json
```

> 注意：容器内的 `/tmp` 是 tmpfs（或 overlay），**文件系统语义与真实 Linux 磁盘不同**。L0 的结论只能用于"代码能否跑通"，不能用于"行为是否一致"。要得到可信的 Linux 结论，必须用**真实 ext4/xfs 卷**（L1 之后）。

**L1 的必查差异项**（预设，便于比对）：

| # | 观察项 | Windows 实测值 | Linux 待测 |
|---|---|---|---|
| 1 | O4 后 `-wal` 是否存在 | 不存在 | ？ |
| 2 | O4 后 `-shm` 是否存在 | 不存在 | ？ |
| 3 | O5 后 `-wal` 大小 | 0 | ？ |
| 4 | O5 后 `-shm` 大小 | 32 768 | ？ |
| 5 | O3 前后 db SHA 是否相同 | 相同 | ？ |
| 6 | U6 的 `errcode` | 776 | ？ |
| 7 | U1c 崩溃后 `-shm` 是否存在 | 存在（32 768） | ？ |

### 5.3 在 Linux 结论出来之前，实现应采取的保守策略

| 策略 | 理由 |
|---|---|
| live 分支的所有副作用断言都写成"在 Windows 上观察到"，不在代码里假设跨平台一致 | §3.4 |
| O5 的"重建"行为**不依赖**：代码必须假设"读取后文件可能变化"，每轮重验 `-wal` 存在性 | 若 Linux 不重建，多一次 `stat` 无害；若重建而没检测，会误判 |
| 日志里记录 `process.platform` 与文件系统类型（能拿到的话） | 便于事后归因 |
| 不在 README 里写"零写入"，写"不修改主库与 WAL；会写 SHM（Windows + NTFS 上还会在缺失时创建 WAL/SHM）" | §3.3 结论 B |

---

## 6. 结论与放行条件

### 6.1 判定：**CONDITIONAL PASS**

| 维度 | 状态 |
|---|---|
| salt 方向错误 | ✅ 已修正，并给出可执行伪代码与 14 条测试设计 |
| salt-1 语义（只在 reset 时变） | ✅ 源码确证，但**实验未验证**（T-4 待跑） |
| live 副作用 | ✅ 五操作矩阵已建立，Windows-only 标注完成 |
| D9′ 规格 | ✅ 已给可实现规格，`maxAge` 待裁决 |
| 跨平台 | ⚠ 未验证，已给 L0–L4 计划 |
| 可编码 | ⚠ **不建议**，见 6.2 |

### 6.2 放行条件（五条，前两条为阻断）

| # | 条件 | 类型 |
|---|---|---|
| **B1** | **T-4 + T-4b + T-2 必须跑**：验证 PASSIVE 与 RESTART 都不改 salt、只有 TRUNCATE 与"写者 rewind"会改。若 T-4 失败，§2.2 的源码解读错误，`delta` 的整个语义要重写；若 T-2 第二步失败，P2 路径不存在，`K` 的物理含义需重估 | **阻断** |
| **B2** | **T-6 必须跑**：验证 uint32 回绕处 `delta === 1` 而非 `suspect`。这是本轮修正的核心断言 | **阻断** |
| **C1** | D9′ 的 `maxAge` 由人工裁决（§4.6 的四个方案之一，或明确选 `null`） | 条件 |
| **C2** | T-1/T-2/T-3/T-5/T-8/T-9 至少各跑一次，确认判定表七行中至少五行被覆盖 | 条件 |
| **C3** | Linux L0 跑通（只为"代码可移植"，不为"行为一致"） | 条件 |

### 6.3 本轮相对 V2 的净变化

| 类型 | 数量 | 内容 |
|---|---|---|
| **推翻** | 1 | salt 方向（V2 表格与伪代码双向写反） |
| **推翻** | 1 | "salt-1 每次 checkpoint 递增"的前提（实际只在 reset 时递增） |
| **新增判据** | 3 | `salt2` 方向确认（三行）；`magic`/`pageSize` 一致性；`wal-appeared` |
| **重写** | 2 | 判定表（7 行）、伪代码（`generationDelta` + 状态机） |
| **新增测试设计** | 14 条 | T-1 … T-14 |
| **新增规格** | 1 | D9′ 的完整可实现规格（§4） |
| **新增计划** | 1 | Linux L0–L4（不改 CI） |
| **降级** | 1 | `ckptSeq` 从"独立判据"降为"`salt1` 的冗余交叉校验" |

### 6.4 停止点

本轮无编码、无建库、无连库、无 checkpoint、无提交。

**待你裁决三件事**：

1. B1/B2 两个实验是否批准（这是本轮修正的唯一硬验证，约 20 分钟）；
2. `maxAge` 选 T0/T1/T2/T3 还是 `null`；
3. Linux L0 是否批准（只跑 docker，不改 CI）。

---

## 附录 A：引用索引

| 编号 | 出处 | 用于 |
|---|---|---|
| `[D-1]` | `fileformat2.html` §4.1 WAL Header Format 表 | salt-1/salt-2 字段定义（措辞为 "with each checkpoint"） |
| `[D-2]` | `fileformat2.html` §4.4 WAL Reset | reset 时 salt-1 递增、salt-2 随机化；旧帧失效；截断可选 |
| `[D-3]` | `wal.c` 文件头注释（经 `walformat.html` / 源码转述） | salt 可用于防止新旧帧同时有效 |
| `[D-4]` | `walformat.html` §2.1 WAL-Index Header | `aSalt` 是 WAL 头的副本，字节序为 WAL 文件字节序 |
| `[D-5]` | `fileformat2.html` §4.1 | WAL 头 Checksum-1/2 覆盖前 24 字节（头自校验依据） |
| `[D-6]` | `fileformat2.html` §4.2 | magic 0x83→大端、0x82→小端计算；校验和始终大端存储 |
| `[D-7]` | `walformat.html` §2.1 | `read-mark[0..4]` 五个读标记（解释 O2 为何改 shm） |
| `[D-8]` | `fileformat2.html` §4.1 帧头 offset 4 | 提交帧的 dbSize，其余为 0 |
| `[D-9]` | `fileformat.html` §3 | rollback journal magic 与三种提交方式（U6 相关） |
| `[D-10]` | `wal.html` §2.2 | 写者在"全部回填 + 无读者"时自动 rewind WAL 到开头（P2 路径的文档依据） |
| `[S-1]` | `wal.c` · `walRestartHdr()` | `1 + sqlite3Get4byte(&aSalt[0])`；`memcpy(&aSalt[1], &salt1, 4)`；`nCkpt++` |
| `[S-2]` | `wal.c` · `walCheckpoint()` | `walRestartHdr` 的唯一调用入口与四个前置条件 |
| `[S-3]` | `wal.c` · `walRestartHdr` 前置注释 | 写锁持有、全量回填、无读者三条保证 |
| `[S-4]` | `wal.c` · `sqlite3Put4byte` / `sqlite3Get4byte` | 大端读写，故 +1 是数值意义的 +1 |
| `[S-5]` | `wal.c` · `pWal->nCkpt++` | ckptSeq 与 salt 同步递增，非独立判据 |
| `[E-*]` | `docs/PHASE1-S1-EXPERIMENT-REPORT.md` | O1–O5 的全部行为数据（win32 + NTFS） |

## 附录 B：与 V2 的逐条差异（便于审核定位）

| V2 位置 | 内容 | V3 处置 |
|---|---|---|
| §4.5 表格第 3 行 | `H_a.salt1 > H_b.salt1` → advanced | **删除**，改为 `delta ∈ [1,K]` + salt2 变化 |
| §4.5 表格第 4 行 | `H_a.salt1 < H_b.salt1` → suspect | **删除**，改为 `delta ∈ [2^31, 2^32)` |
| §4.5 正文 | "copy-after < copy-before 是不同文件" | **保留**（语义正确），并入新表第 7 行 |
| §4.5 伪代码块 | 沿用错误方向 | **整体替换**为 §2.8 的 `generationDelta` + 状态机 |
| §4.1 引用的字段表（V2 编号 D-10） | 称 salt-1 "incremented with each checkpoint" | **降级为"文档措辞不精确"**，以源码为准（§2.2） |
| §4.5 "差值 ≤ 64" 的理由 | "64 次 checkpoint 不合理" | **改写**为"64 次 reset 不合理"（§2.6） |
| §4.5 `ckptSeq` 比较 | 与 salt 并列 | **降为**交叉校验（§2.3） |
| §6.8 "零写入" | "原理上不成立" | **精确化为**五操作矩阵（§3.2） |
| §13 D9′ | "必须显式裁决" | **落成规格**（§4） |

## 附录 C：本轮文件变更

```
新增  docs/PHASE1-S1-DESIGN-REVIEW-V3.md   （本文件）
遗留  docs/PHASE1-S1-DESIGN-REVIEW.md      （V1，未 add）
遗留  docs/PHASE1-S1-DESIGN-REVIEW-V2.md   （V2，未 add）
遗留  docs/PHASE1-S1-EXPERIMENT-REPORT.md  （实验报告，未 add）
遗留  scripts/experiments/s1-probe.mjs     （实验脚本，未 add）
```

`git status --short`：

```
?? docs/PHASE1-S1-DESIGN-REVIEW-V3.md
?? docs/PHASE1-S1-DESIGN-REVIEW-V2.md
?? docs/PHASE1-S1-DESIGN-REVIEW.md
?? docs/PHASE1-S1-EXPERIMENT-REPORT.md
?? scripts/experiments/
```

`git diff --stat` 为空 —— 无任何已跟踪文件被修改。`lib/`、`index.js`、`test/`、`scripts/*.mjs`（既有）、`.github/`、`V0.1-FROZEN.md` 全部未触碰。
