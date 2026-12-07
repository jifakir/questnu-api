import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { SeedLedger } from './seed-ledger.schema';

/**
 * Keeps the startup seed from overriding the admin. Seed files can only add
 * records the seed has never added before; anything an admin edits or deletes
 * afterwards stays that way. One-time data fixes run once, ever.
 */
@Injectable()
export class SeedLedgerService {
  constructor(
    @InjectModel(SeedLedger.name)
    private readonly ledger: Model<SeedLedger>,
  ) {}

  /** Runs [fix] the first time [name] is seen and never again. */
  async once<T>(name: string, fix: () => Promise<T>): Promise<T | undefined> {
    const id = `once:${name}`;
    if (await this.ledger.exists({ _id: id }).exec()) return undefined;
    const result = await fix();
    await this.ledger
      .updateOne(
        { _id: id },
        { $setOnInsert: { at: new Date() } },
        { upsert: true },
      )
      .exec();
    return result;
  }

  /**
   * The [keys] the seed has never added. The first time a [kind] is seen,
   * every record already in the database counts as seeded, so the admin's
   * current data is the starting point.
   */
  async unseen(
    kind: string,
    keys: string[],
    existing: () => Promise<string[]>,
  ): Promise<Set<string>> {
    const id = `keys:${kind}`;
    const doc = await this.ledger.findById(id).lean().exec();
    let seen: Set<string>;
    if (doc?.keys) {
      seen = new Set(doc.keys);
    } else {
      const current = await existing();
      await this.ledger
        .updateOne(
          { _id: id },
          { $addToSet: { keys: { $each: current } }, $set: { at: new Date() } },
          { upsert: true },
        )
        .exec();
      seen = new Set(current);
    }
    return new Set(keys.filter((key) => key && !seen.has(key)));
  }

  /** Records [keys] as seeded, so they are never added again. */
  async remember(kind: string, keys: string[]) {
    const unique = [...new Set(keys.filter(Boolean))];
    if (!unique.length) return;
    await this.ledger
      .updateOne(
        { _id: `keys:${kind}` },
        { $addToSet: { keys: { $each: unique } }, $set: { at: new Date() } },
        { upsert: true },
      )
      .exec();
  }
}
