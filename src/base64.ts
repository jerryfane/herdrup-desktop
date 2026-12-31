export async function blobToBase64(blob: Blob): Promise<string> {
 const bytes = new Uint8Array(await blob.arrayBuffer());
 let binary = "";
 const chunk = 0x8000;
 for (let i = 0; i < bytes.length; i += chunk) {
  binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
 }
 return btoa(binary);
}

export function base64ToBlob(data: string, type: string): Blob {
 const binary = atob(data);
 const bytes = new Uint8Array(binary.length);
 for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
 return new Blob([bytes], { type });
}
