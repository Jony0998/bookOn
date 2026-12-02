import mongoose, { Schema } from "mongoose";
import { MemberStatus, MemberType } from "../libs/types/enums/member.enum";

// Two approaches to defining a schema: 1. Schema first, 2. Code first.
// This app uses the schema-first approach.

const memberSchema = new Schema({
  memberType: {
    type: String,
    enum: MemberType,
    default: MemberType.USER,
  },

  memberStatus: {
    type: String,
    enum: MemberStatus,
    default: MemberStatus.ACTIVE,
  },

  memberNick: {
    type: String,
    index: { unique: true, sparse: true },
    required: true,
  },

  // Optional since email signup; unique when present
  memberPhone: {
    type: String,
    index: { unique: true, sparse: true },
  },

  memberEmail: {
    type: String,
    lowercase: true,
    trim: true,
    index: { unique: true, sparse: true },
  },

  memberEmailVerified: {
    type: Boolean,
    default: false,
  },

  memberPassword: {
    type: String,
    select: false,
    required: true,
  },

  memberAddress: {
    type: String,
  },

  memberDesc: {
    type: String,
  },

  memberImage: {
    type: String,
  },

  memberPoints: {
    type: Number,
    default: 0,
  },

  /** Telegram chat linked to this account (bot notifications). Never sent to clients. */
  telegramChatId: {
    type: String,
    select: false,
    index: { unique: true, sparse: true },
  },
  telegramLang: { type: String, enum: ["uz", "ru", "en"], select: false },
  telegramLinkedAt: { type: Date, select: false },


}, {timestamps: true}); //  {timestamps: true} --  bu orqali biz databaseda  createdAt , updatedAt malumotlarini qoyib beradi


export default mongoose.model("Member", memberSchema)
