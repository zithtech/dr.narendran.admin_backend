import { NotFoundError, ValidationError } from '@/http/errors.js';
import { imageExtensionForUpload } from '@/modules/chat/fileValidation.js';
import { signPhotoUrl } from '@/modules/s3/signStoredUrl.js';

import {
  deletePatientProfileImage,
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

  if (profile.profileImageUrl) {
    profile.profileImageUrl = await signPhotoUrl(profile.profileImageUrl);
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
  if (updated.profileImageUrl) {
    updated.profileImageUrl = await signPhotoUrl(updated.profileImageUrl);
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
  const fileExt = imageExtensionForUpload(contentType);
  const safeType = documentType.replace(/[^a-zA-Z0-9._-]/g, '_');
  const key = `patient-profiles/${userId}/${safeType}_${Date.now()}.${fileExt}`;
  return s3Service.getUploadUrl(key, contentType);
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
  const directUrl = options.avatarUrl ?? options.profileImageUrl;
  if (directUrl) {
    await profileRepository.updateAvatarUrl(userId, directUrl);

    return {avatarUrl: (await signPhotoUrl(directUrl)) ?? ''};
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
      signedAvatarUrl = await s3Service.getReadUrl(uploaded.key);
    } catch {
      // Keep un-signed URL if signing fails
    }
    return {avatarUrl: signedAvatarUrl};
  }

  throw new Error('Invalid avatar data provided.');
}
