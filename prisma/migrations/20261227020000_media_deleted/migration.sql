-- SRS §12 Retensi: file media yatim > 7 hari dihapus dari penyimpanan; baris ditandai DELETED (tanpa DELETE).
ALTER TYPE "media_status" ADD VALUE 'DELETED';
