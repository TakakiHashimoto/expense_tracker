import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";
import { Toaster } from "sonner";

// Self-hosted, unmodified google/fonts files (SIL OFL 1.1, licence beside each file).
// Provenance and SHA-256: src/app/fonts/README.md
const geistSans = localFont({
  src: "./fonts/geist/Geist-Variable.ttf",
  weight: "100 900",
  style: "normal",
  variable: "--font-geist-sans",
});

const geistMono = localFont({
  src: "./fonts/geist-mono/GeistMono-Variable.ttf",
  weight: "100 900",
  style: "normal",
  variable: "--font-geist-mono",
});

const poppins = localFont({
  src: [
    { path: "./fonts/poppins/Poppins-Regular.ttf", weight: "400", style: "normal" },
    { path: "./fonts/poppins/Poppins-Medium.ttf", weight: "500", style: "normal" },
    { path: "./fonts/poppins/Poppins-SemiBold.ttf", weight: "600", style: "normal" },
    { path: "./fonts/poppins/Poppins-Bold.ttf", weight: "700", style: "normal" },
  ],
  variable: "--font-poppins",
});

export const metadata: Metadata = {
  title: "BankOS",
  description:
    "A personal finance dashboard for tracking accounts, transactions, and budgets.",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={poppins.variable}>
      <head>
        <link
          href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:wght,FILL@100..700,0..1&amp;display=swap"
          rel="stylesheet"
        />
      </head>
      <body
        className={`${geistSans.variable} ${geistMono.variable} ${poppins.variable} antialiased`}
      >
        {children}
        <Toaster position="top-center" className="w-50 h-30 text-2xl" />
      </body>
    </html>
  );
}
