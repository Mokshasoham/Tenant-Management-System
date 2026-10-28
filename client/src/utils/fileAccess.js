import apiClient from '../services/apiClient';

/**
 * Centralized client-side utility to securely open or download files.
 * Handles fetching temporary signed S3/Local URLs from the backend and opening them in a new tab.
 */
export const openSecureFile = async (docUrl) => {
  if (!docUrl) return;

  try {
    let fileId = '';
    const downloadMatch = docUrl.match(/\/api\/files\/download\/([a-f\d]{24})/i);
    if (downloadMatch) {
      fileId = downloadMatch[1];
    } else if (/^[a-f\d]{24}$/i.test(docUrl)) {
      fileId = docUrl;
    }

    let url = '';

    if (fileId && /^[a-f\d]{24}$/i.test(fileId)) {
      const res = await apiClient.get(`/files/signed-url/${fileId}`);
      const data = res?.data || res;
      if (data?.success && data?.url) {
        url = data.url;
      }
    } else if (docUrl.startsWith('http://') || docUrl.startsWith('https://')) {
      url = docUrl;
    }

    if (url) {
      // If it's a relative API download URL, prepend backend base URL
      if (!url.startsWith('http')) {
        const baseURL = apiClient.defaults.baseURL || '';
        const serverOrigin = baseURL.endsWith('/api') ? baseURL.slice(0, -4) : baseURL;
        const cleanServer = (serverOrigin || window.location.origin).replace(/\/$/, '');
        const cleanPath = url.startsWith('/') ? url : '/' + url;
        url = `${cleanServer}${cleanPath}`;
      }
      window.open(url, '_blank');
    } else {
      console.error('[openSecureFile] Failed to resolve secure URL for:', docUrl);
      alert('Access Denied: You do not have permission to view this document.');
    }
  } catch (err) {
    console.error('[openSecureFile] Failed to resolve secure URL:', err);
    const msg = err?.message || err?.error?.message || err?.response?.data?.message || 'Access Denied: You do not have permission to view this document.';
    alert(msg);
  }
};

/**
 * Centralized client-side helper to securely download authenticated reports (e.g. exit reports, renewal sheets).
 * Issues an authenticated GET request via apiClient with responseType: 'blob' so the JWT session token
 * is transmitted securely in the Authorization header instead of being exposed in URL query parameters.
 *
 * @param {string} endpointUrl - API route path (e.g., '/lease/123/exit-report')
 * @param {string} fallbackFilename - Download filename (e.g., 'exit_report_123.pdf')
 * @param {object} [options] - Optional configurations (e.g., { preview: false })
 * @returns {Promise<boolean>} - True if download was initiated, false on error
 */
export const downloadAuthenticatedReport = async (endpointUrl, fallbackFilename = 'report.pdf', options = {}) => {
  if (!endpointUrl) return false;

  try {
    const res = await apiClient.get(endpointUrl, { responseType: 'blob' });
    // Support both direct Axios response object (res.data) and intercepted unwrapped response
    const blob = (res && res.data instanceof Blob)
      ? res.data
      : (res instanceof Blob
        ? res
        : (res?.data ? new Blob([res.data], { type: 'application/pdf' }) : (res ? new Blob([res], { type: 'application/pdf' }) : null)));

    if (!blob) {
      throw new Error('No report data received from server');
    }

    const blobUrl = window.URL.createObjectURL(blob);

    if (options.preview) {
      window.open(blobUrl, '_blank');
    } else {
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = fallbackFilename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }

    // Safely delay object URL revocation to ensure the browser has initiated the download stream
    setTimeout(() => {
      try {
        if (typeof window !== 'undefined' && window.URL && typeof window.URL.revokeObjectURL === 'function') {
          window.URL.revokeObjectURL(blobUrl);
        }
      } catch (_) {}
    }, 60000);

    return true;
  } catch (err) {
    console.error('[downloadAuthenticatedReport] Failed to download report:', err);
    let errorMessage = 'Failed to download report. Please try again.';

    if (err?.response?.data instanceof Blob) {
      try {
        const errorText = await err.response.data.text();
        const parsed = JSON.parse(errorText);
        errorMessage = parsed?.message || parsed?.error?.message || errorMessage;
      } catch (_) {
        // Blob content was not valid JSON
      }
    } else if (typeof err?.response?.data === 'string') {
      try {
        const parsed = JSON.parse(err.response.data);
        errorMessage = parsed?.message || parsed?.error?.message || err.response.data;
      } catch (_) {
        errorMessage = err.response.data;
      }
    } else if (err?.response?.data?.message) {
      errorMessage = err.response.data.message;
    } else if (err?.message) {
      errorMessage = err.message;
    }

    if (typeof window !== 'undefined' && typeof window.alert === 'function') {
      window.alert(errorMessage);
    } else if (typeof alert === 'function') {
      alert(errorMessage);
    }
    return false;
  }
};

