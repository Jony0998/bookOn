import mongoose, { Schema } from "mongoose";

/**
 * "Tell me when it's back": one reader (email) waiting for one sold-out book.
 * notifiedAt is set once the email went out; asking again resets it.
 */
const stockAlertSchema = new Schema(
  {
    productId: { type: Schema.Types.ObjectId, ref: "Product", required: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    memberId: { type: Schema.Types.ObjectId, ref: "Member" },
    name: { type: String, trim: true },
    lang: { type: String, enum: ["uz", "ru", "en"], default: "uz" },
    notifiedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

stockAlertSchema.index({ productId: 1, email: 1 }, { unique: true });
stockAlertSchema.index({ productId: 1, notifiedAt: 1 });

export default mongoose.model("StockAlert", stockAlertSchema, "stockAlerts");
