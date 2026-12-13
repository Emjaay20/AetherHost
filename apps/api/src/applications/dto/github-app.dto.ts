import { IsString, Matches, MinLength, MaxLength } from 'class-validator';

export class GithubAppCallbackDto {
  @IsString()
  @Matches(/^\d{1,20}$/, { message: 'installationId must be a numeric GitHub installation ID' })
  installationId!: string;

  @IsString()
  @MinLength(16)
  @MaxLength(256)
  state!: string;
}
