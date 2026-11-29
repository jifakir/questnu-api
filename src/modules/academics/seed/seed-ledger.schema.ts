import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

/**
 * What the startup seed has already done, so it never redoes it:
 * `once:<name>` marks a one-time data fix as done; `keys:<kind>` lists every
 * record of that kind the seed has ever added (or found already there).
 */
@Schema({ collection: 'seed_ledger', versionKey: false })
export class SeedLedger {
  @Prop({ type: String, required: true })
  _id: string;

  @Prop({ type: [String], default: undefined })
  keys?: string[];

  @Prop({ type: Date, default: () => new Date() })
  at: Date;
}

export const SeedLedgerSchema = SchemaFactory.createForClass(SeedLedger);
