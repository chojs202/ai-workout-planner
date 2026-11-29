import type { Response } from "express";
import jwt from "jsonwebtoken";

export function issueAuthCookie(response: Response, userId: string, tokenVersion: number): void {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET 환경변수가 설정되지 않았습니다.");
  const token = jwt.sign({ tokenVersion }, secret, {
    subject: userId,
    expiresIn: "1d",
    algorithm: "HS256",
  });
  response.cookie("auth_token", token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 24 * 60 * 60 * 1000,
    path: "/",
  });
}
