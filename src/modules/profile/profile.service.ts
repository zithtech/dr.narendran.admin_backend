import { NotFoundError, ValidationError } from '@/http/errors.js';

import { env } from '@/config/env.js';

import {
  deletePatientProfileImage,
  normalizeProfileImageReference,
  uploadPatientProfileImage,
} from '../patients/patientProfileImage.service.js';
import { validatePatientAndEmergencyPhones } from '../patients/phoneValidation.utils.js';
import { s3Service } from '../s3/s3.service.js';
import * as profileRepository from './profile.repository.js';
import type {
  PatientMedicalInfo,
  PatientProfile,
  UpdateMedicalInfoData,
  UpdateProfileData,
} from './profile.types.js';

export async function getProfile(userId: string): Promise<PatientProfile> {
  const profile = await profileRepository.findByUserId(userId);
  if (!profile) {
    throw new NotFoundError('Patient profile not found.');
  }

  if (profile.profileImageUrl?.includes('amazonaws.com')) {
    try {
      const parts = profile.profileImageUrl.split('.amazonaws.com/');
      if (parts[1]) {
        const key = parts[1].split('?')[0];
        if (key) {
          profile.profileImageUrl = await s3Service.getReadUrl(
            decodeURIComponent(key),
            86400,
          );
        }
      }
    } catch {
      // Keep un-signed fallback URL if signing fails
    }
  }

  return profile;
}

export async function updateProfile(
  userId: string,
  data: UpdateProfileData,
): Promise<PatientProfile> {
  if (data.emergencyContacts && data.mobileNumber) {
    validatePatientAndEmergencyPhones(data.mobileNumber, data.emergencyContacts);
  } else if (data.emergencyContacts) {
    const existing = await profileRepository.findByUserId(userId);
    if (existing?.mobileNumber) {
      validatePatientAndEmergencyPhones(existing.mobileNumber, data.emergencyContacts);
    }
  }

  const updated = await profileRepository.upsertProfile(userId, data);
  if (updated.profileImageUrl?.includes('amazonaws.com')) {
    try {
      const parts = updated.profileImageUrl.split('.amazonaws.com/');
      if (parts[1]) {
        const key = parts[1].split('?')[0];
        if (key) {
          updated.profileImageUrl = await s3Service.getReadUrl(
            decodeURIComponent(key),
            86400,
          );
        }
      }
    } catch {
      // Keep un-signed fallback URL if signing fails
    }
  }
  return updated;
}

export async function getMedicalInfo(
  userId: string,
): Promise<PatientMedicalInfo> {
  const profile = await profileRepository.findByUserId(userId);
  if (!profile) {
    throw new NotFoundError('Patient profile not found.');
  }
  return profile.basicMedicalInfo;
}

export async function updateMedicalInfo(
  userId: string,
  data: UpdateMedicalInfoData,
): Promise<PatientMedicalInfo> {
  return profileRepository.upsertMedicalInfo(userId, data);
}

export async function getPresignedUploadUrl(
  userId: string,
  contentType = 'image/jpeg',
  documentType = 'profile_picture',
): Promise<{uploadUrl: string; fileUrl: string; key: string}> {
  const fileExt = contentType.includes('png')
    ? 'png'
    : contentType.includes('webp')
      ? 'webp'
      : 'jpg';
  const key = `patient-profiles/${userId}/${documentType}_${Date.now()}.${fileExt}`;
  return s3Service.getUploadUrl(key, contentType);
}

/**
 * Accepts a client-supplied avatar reference only if it points at our object
 * storage: an S3 / R2 object URL (presigned query strings are stripped) or a bare
 * storage key. Local paths such as `/uploads/...` and arbitrary external URLs are
 * rejected, so an avatar can never reference the container disk.
 */
function toStorageAvatarReference(value?: string | null): string | null {
  if (value === undefined || value === null || value.trim() === '') return null;
  const ref = normalizeProfileImageReference(value);
  if (!ref) return null;

  if (/^https:\/\//i.test(ref)) {
    let host = '';
    try {
      host = new URL(ref).hostname.toLowerCase();
    } catch {
      throw new ValidationError('Invalid avatar URL.');
    }
    let r2PublicHost = '';
    try {
      r2PublicHost = env.R2_PUBLIC_URL ? new URL(env.R2_PUBLIC_URL).hostname.toLowerCase() : '';
    } catch {
      r2PublicHost = '';
    }
    if (
      host.endsWith('.amazonaws.com') ||
      host.endsWith('.r2.cloudflarestorage.com') ||
      (r2PublicHost !== '' && host === r2PublicHost)
    ) {
      return ref;
    }
    throw new ValidationError('Avatar must be stored in the application\'s file storage.');
  }

  // A bare object-storage key (e.g. patient-profiles/<user>/profile_picture_123.jpg or
  // uploads/patient-profiles/...). A leading "/" (a local path such as /uploads/x.jpg),
  // a scheme or a traversal segment is rejected.
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(ref) || ref.includes('..')) {
    throw new ValidationError('Avatar must be stored in the application\'s file storage.');
  }
  return ref;
}

export async function uploadAvatar(
  userId: string,
  options: {
    avatarUrl?: string | undefined;
    profileImageUrl?: string | undefined;
    base64Image?: string | undefined;
    mimeType?: string | undefined;
  },
): Promise<{avatarUrl: string}> {
  const directUrl = toStorageAvatarReference(options.avatarUrl ?? options.profileImageUrl);
  if (directUrl) {
    await profileRepository.updateAvatarUrl(userId, directUrl);

    let signedAvatarUrl = directUrl;
    if (directUrl.includes('amazonaws.com')) {
      try {
        const parts = directUrl.split('.amazonaws.com/');
        if (parts[1]) {
          const key = parts[1].split('?')[0];
          if (key) {
            signedAvatarUrl = await s3Service.getReadUrl(
              decodeURIComponent(key),
              86400,
            );
          }
        }
      } catch {
        // Keep un-signed fallback URL if signing fails
      }
    }
    return {avatarUrl: signedAvatarUrl};
  }

  if (options.base64Image) {
    const base64Data = options.base64Image.replace(
      /^data:image\/[\w+.-]+;base64,/,
      '',
    );
    const buffer = Buffer.from(base64Data, 'base64');

    // Stored in S3 via the existing S3 service, never the local uploads folder.
    const uploaded = await uploadPatientProfileImage({
      buffer,
      mimeType: options.mimeType ?? null,
      originalName: 'avatar',
      subfolder: userId,
    });

    try {
      await profileRepository.updateAvatarUrl(userId, uploaded.url);
    } catch (dbErr) {
      // Don't leave an orphaned object in the bucket if the record can't point at it.
      await deletePatientProfileImage(uploaded.key);
      throw dbErr;
    }

    let signedAvatarUrl = uploaded.url;
    try {
      signedAvatarUrl = await s3Service.getReadUrl(uploaded.key, 86400);
    } catch {
      // Keep un-signed URL if signing fails
    }
    return {avatarUrl: signedAvatarUrl};
  }

  throw new Error('Invalid avatar data provided.');
}
