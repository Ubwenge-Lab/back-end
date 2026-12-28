import {
  IsString,
  IsEmail,
  IsNotEmpty,
  IsEnum,
  IsOptional,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class OnboardHospitalStaffDto {
  @ApiProperty({ example: 'dr.mutoni@cityhospital.com' })
  @IsEmail()
  email: string;

  @ApiProperty({ example: 'Amina' })
  @IsString()
  @IsNotEmpty()
  firstName: string;

  @ApiProperty({ example: 'Mutoni' })
  @IsString()
  @IsNotEmpty()
  lastName: string;

  @ApiPropertyOptional({ example: '+250780000001' })
  @IsOptional()
  @IsString()
  phone?: string;

  @ApiProperty({ enum: ['DOCTOR', 'NURSE', 'RECEPTIONIST', 'TECHNICIAN'] })
  @IsEnum(['DOCTOR', 'NURSE', 'RECEPTIONIST', 'TECHNICIAN'])
  role: 'DOCTOR' | 'NURSE' | 'RECEPTIONIST' | 'TECHNICIAN';

  @ApiPropertyOptional({
    example: 'Cardiology',
    description: 'Required when role is DOCTOR',
  })
  @IsOptional()
  @IsString()
  specialization?: string;

  @ApiPropertyOptional({
    enum: ['LAB', 'RADIOLOGY'],
    description: 'Required when role is TECHNICIAN',
  })
  @IsOptional()
  @IsEnum(['LAB', 'RADIOLOGY'])
  technicianSpecialization?: 'LAB' | 'RADIOLOGY';

  @ApiPropertyOptional({
    example: 'RW-MED-2024-001',
    description: 'Required when role is DOCTOR',
  })
  @IsOptional()
  @IsString()
  licenseNumber?: string;

  @ApiPropertyOptional({
    example:
      'Specialist in interventional cardiology with 10 years of experience.',
  })
  @IsOptional()
  @IsString()
  bio?: string;

  @ApiPropertyOptional({
    description:
      'Optional department to post the staff member to: the `id` of a department of the caller\'s hospital (GET /hospitals/{hospitalId}/departments, rows the hospital added via POST /hospitals/{hospitalId}/departments). Stored as the staff member\'s department.',
    example: '3f0c2d0e-6a58-4a39-9d3c-1b2f6f0d9a11',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  departmentId?: string;
}
