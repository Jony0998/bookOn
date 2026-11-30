import mongoose, { Schema } from "mongoose";

/**
 * A signed-in reader's cart, mirrored from the browser so the shop can send
 * one "books are waiting in your cart" reminder. _id is the member id.
 */
const cartSchema = new Schema(
  {
    _id: { type: Schema.Types.ObjectId, ref: "Member" },
    items: {
      type: [
        new Schema(
          {
            productId: { type: Schema.Types.ObjectId, ref: "Product", required: true },
            quantity: { type: Number, required: true, min: 1, max: 99 },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    lang: { type: String, enum: ["uz", "ru", "en"], default: "uz" },
    /** the reminder for the current contents went out */
    remindedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false }
);

export default mongoose.model("Cart", cartSchema, "carts");
